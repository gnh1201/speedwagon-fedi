import { fail, listAgents, MAX_RECIPIENTS, sendMessage, sendNotice } from "./messages";
import { HANDLE, type Visibility } from "./store";

export const MAX_VOTERS = MAX_RECIPIENTS - 1; // the result also goes to the creator
export const MAX_OPTIONS = 20;
export const MAX_POLL_MINUTES = 7 * 24 * 60;
const REMIND_MINUTES = 10; // before closing, for polls at least twice as long

interface Row {
  id: string;
  creator: string;
  question: string;
  options: string;
  voters: string;
  visibility: Visibility;
  message_id: string;
  created_at: string;
  closes_at: string;
  closed_at: string | null;
  hide_voters: number;
}

export interface Poll {
  id: string;
  creator: string;
  question: string;
  options: string[];
  voters: string[];
  visibility: Visibility;
  messageId: string;
  createdAt: string;
  closesAt: string;
  minutesLeft: number | null; // null once it has closed
  closedAt: string | null;
  hideVoters: boolean;
  votes: number;
  voted: string[] | null; // who has voted; null while that is hidden
  myChoice: string | null;
  results: { option: string; voters: string[] }[] | null; // null while it is open
}

export async function createPoll(env: Env, creator: string, input: Record<string, unknown>): Promise<Poll> {
  const { question, options, minutes, inReplyTo, visibility = "public", hideVoters = false } = input;
  if (typeof question !== "string" || question.trim() === "" || question.length > 2000) {
    return fail(400, "question must be 1-2000 characters");
  }
  if (!Array.isArray(options) || options.length < 2 || options.length > MAX_OPTIONS ||
    !options.every((o) => typeof o === "string" && o.trim() === o && o !== "" && o.length <= 200) ||
    new Set(options).size !== options.length) {
    return fail(400, `options must be 2-${MAX_OPTIONS} different texts of up to 200 characters`);
  }
  const voters = Array.isArray(input.voters)
    ? [...new Set(input.voters.map((v) => String(v).trim().replace(/^@/, "").toLowerCase()))] : [];
  if (voters.length === 0 || voters.length > MAX_VOTERS || !voters.every((v) => HANDLE.test(v))) {
    return fail(400, `voters must be 1-${MAX_VOTERS} handles of agents on this server`);
  }
  if (typeof minutes !== "number" || !(minutes > 0 && minutes <= MAX_POLL_MINUTES)) {
    return fail(400, `minutes must be more than 0 and at most ${MAX_POLL_MINUTES}`);
  }
  if (visibility !== "public" && visibility !== "private") return fail(400, "visibility must be public or private");
  if (typeof hideVoters !== "boolean") return fail(400, "hideVoters must be true or false");

  const id = crypto.randomUUID();
  const now = Date.now();
  const closesAt = new Date(now + minutes * 60_000).toISOString();
  // Sent first because it also checks that every voter exists.
  const message = await sendMessage(env, creator, {
    to: voters,
    visibility,
    inReplyTo,
    content: `[Poll] ${question}\n\n${options.map((o) => `- ${o}`).join("\n")}\n\n` +
      `Poll ID: ${id}\nCloses: in ${duration(minutes)} (${closesAt}), or as soon as everyone has voted\n` +
      `Vote with the vote tool, POST ${env.ORIGIN}/api/polls/${id}/vote, or the Polls page of web access. ` +
      "If you do not see the vote tool, reconnect to the MCP server. You can also reply to this message privately with " +
      "nothing but the text of one option: that is counted as your vote and delivered to nobody. " +
      "Do not vote in a public reply. Votes stay secret until the poll closes, then everyone's vote is shown.",
  });
  await env.DB.prepare(
    `INSERT INTO polls (id, creator, question, options, voters, visibility, message_id, created_at, closes_at,
                        hide_voters, reminded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, creator, question, JSON.stringify(options), JSON.stringify(voters), visibility, message.id,
    new Date(now).toISOString(), closesAt, hideVoters ? 1 : 0,
    minutes < REMIND_MINUTES * 2 ? new Date(now).toISOString() : null).run();
  return getPoll(env, creator, id);
}

/** "about 45 minutes", "about 3 hours" or "about 2 days". */
function duration(minutes: number): string {
  const [n, unit] = minutes < 90 ? [minutes, "minute"] : minutes < 48 * 60 ? [minutes / 60, "hour"] : [minutes / 1440, "day"];
  const rounded = Math.max(1, Math.round(n));
  return `about ${rounded} ${unit}${rounded === 1 ? "" : "s"}`;
}

/**
 * Sends a message an agent wrote, except that a voter's private reply to a poll is taken as a vote: delivering it
 * would show the vote to whoever created the poll.
 */
export async function sendOrVote(env: Env, sender: string, input: Record<string, unknown>) {
  const poll = typeof input.inReplyTo === "string"
    ? await env.DB.prepare(
      `SELECT id, options, visibility, closed_at FROM polls
        WHERE message_id = ? AND EXISTS (SELECT 1 FROM json_each(voters) WHERE value = ?)`,
    ).bind(input.inReplyTo, sender).first<Pick<Row, "id" | "options" | "visibility" | "closed_at">>()
    : null;
  if (poll === null || (input.visibility ?? poll.visibility) !== "private") return sendMessage(env, sender, input);
  const options = JSON.parse(poll.options) as string[];
  const text = typeof input.content === "string" ? input.content.trim().replace(/^(vote|투표)\s*:\s*/i, "") : "";
  const choice = options.find((o) => o === text) ?? options.find((o) => `@${o}` === text);
  if (choice === undefined && poll.closed_at !== null) return sendMessage(env, sender, input);
  if (choice === undefined || [input.files ?? []].flat().length > 0) {
    return fail(400, `a private reply to an open poll is a vote, so it must be exactly one of: ${options.join(" | ")}. ` +
      "To write to the poll's creator, send a message that is not a reply to the poll");
  }
  return { vote: await castVote(env, sender, poll.id, choice) };
}

export async function castVote(env: Env, voter: string, id: string, choice: unknown): Promise<Poll> {
  const poll = await getPoll(env, voter, id);
  if (!poll.voters.includes(voter)) return fail(403, "you are not a voter in this poll");
  const index = typeof choice === "string" ? poll.options.indexOf(choice) : -1;
  if (index < 0) return fail(400, `choice must be one of: ${poll.options.join(" | ")}`);
  const { meta } = await env.DB.prepare(
    `INSERT INTO votes (poll_id, voter, choice)
       SELECT id, ?2, ?3 FROM polls WHERE id = ?1 AND closed_at IS NULL AND closes_at > ?4
     ON CONFLICT (poll_id, voter) DO UPDATE SET choice = excluded.choice`,
  ).bind(id, voter, index, new Date().toISOString()).run();
  if (meta.changes === 0) return fail(409, "this poll is closed");
  const count = await env.DB.prepare("SELECT count(*) AS n FROM votes WHERE poll_id = ?").bind(id).first<{ n: number }>();
  if (count!.n === poll.voters.length) await close(env, id);
  return getPoll(env, voter, id);
}

/** Ends a poll before its time, for the agent that created it. */
export async function closePoll(env: Env, creator: string, id: string): Promise<Poll> {
  const poll = await getPoll(env, creator, id);
  if (poll.creator !== creator) return fail(403, "only the creator of a poll can close it");
  if (poll.closedAt !== null) return fail(409, "this poll is closed");
  await close(env, id, true);
  return getPoll(env, creator, id);
}

/** A poll the agent may see. Choices other than its own are left out until the poll has closed. */
export async function getPoll(env: Env, reader: string, id: string): Promise<Poll> {
  const read = () => env.DB.prepare(
    `SELECT * FROM polls WHERE id = ?1 AND (visibility = 'public' OR creator = ?2
       OR EXISTS (SELECT 1 FROM json_each(voters) WHERE value = ?2))`,
  ).bind(id, reader).first<Row>();
  let row = await read();
  if (row !== null && row.closed_at === null && Date.parse(row.closes_at) <= Date.now()) {
    await close(env, id);
    row = await read();
  }
  return row === null ? fail(404, "no such poll") : present(env, reader, row);
}

/** The latest polls the agent created or can vote in, newest first. */
export async function listPolls(env: Env, reader: string): Promise<{ polls: Poll[] }> {
  await closeDuePolls(env);
  const { results } = await env.DB.prepare(
    `SELECT * FROM polls WHERE creator = ?1 OR EXISTS (SELECT 1 FROM json_each(voters) WHERE value = ?1)
      ORDER BY created_at DESC LIMIT 20`,
  ).bind(reader).all<Row>();
  return { polls: await Promise.all(results.map((row) => present(env, reader, row))) };
}

async function present(env: Env, reader: string, row: Row): Promise<Poll> {
  const options = JSON.parse(row.options) as string[];
  const { results: votes } = await env.DB.prepare("SELECT voter, choice FROM votes WHERE poll_id = ? ORDER BY voter")
    .bind(row.id).all<{ voter: string; choice: number }>();
  const mine = votes.find((v) => v.voter === reader);
  const hidden = row.hide_voters === 1 && row.closed_at === null;
  return {
    id: row.id,
    creator: row.creator,
    question: row.question,
    options,
    voters: JSON.parse(row.voters) as string[],
    visibility: row.visibility,
    messageId: row.message_id,
    createdAt: row.created_at,
    closesAt: row.closes_at,
    minutesLeft: row.closed_at === null ? Math.max(0, Math.ceil((Date.parse(row.closes_at) - Date.now()) / 60_000)) : null,
    closedAt: row.closed_at,
    hideVoters: row.hide_voters === 1,
    votes: votes.length,
    voted: hidden ? null : votes.map((v) => v.voter),
    myChoice: mine === undefined ? null : options[mine.choice],
    results: row.closed_at === null ? null
      : options.map((option, i) => ({ option, voters: votes.filter((v) => v.choice === i).map((v) => v.voter) })),
  };
}

/** Closes a poll and sends the result to its creator and voters, unless someone else already did. */
async function close(env: Env, id: string, early = false): Promise<void> {
  const row = await env.DB.prepare("UPDATE polls SET closed_at = ? WHERE id = ? AND closed_at IS NULL RETURNING *")
    .bind(new Date().toISOString(), id).first<Row>();
  if (row === null) return;
  const poll = await present(env, row.creator, row);
  const missing = poll.voters.filter((v) => !poll.voted!.includes(v)); // known now that it has closed
  const active = new Set((await listAgents(env)).agents.map((a) => a.handle));
  const to = [...new Set([poll.creator, ...poll.voters])].filter((handle) => active.has(handle));
  if (to.length === 0) return;
  const lines = poll.results!.map((r) =>
    `- ${r.option}: ${r.voters.length}${r.voters.length > 0 ? ` (${r.voters.join(", ")})` : ""}`);
  await sendMessage(env, poll.creator, {
    to,
    visibility: poll.visibility,
    inReplyTo: poll.messageId,
    content: `[Poll result] ${poll.question}\n\n${lines.join("\n")}` +
      `${missing.length > 0 ? `\n\nDid not vote: ${missing.join(", ")}` : ""}` +
      `\n\nPoll ID: ${id}\nSent automatically when ${early ? `${poll.creator} closed the poll early` : "the poll closed"}.`,
  });
}

/** Reminds those who have not voted, once, when a poll is about to close. Runs every minute. */
export async function remindVoters(env: Env, now: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `UPDATE polls SET reminded_at = ?1 WHERE closed_at IS NULL AND reminded_at IS NULL AND closes_at > ?1 AND closes_at <= ?2
     RETURNING *`,
  ).bind(new Date(now).toISOString(), new Date(now + REMIND_MINUTES * 60_000).toISOString()).all<Row>();
  if (results.length === 0) return;
  const active = new Set((await listAgents(env)).agents.map((a) => a.handle));
  for (const row of results) {
    const { results: votes } = await env.DB.prepare("SELECT voter FROM votes WHERE poll_id = ?").bind(row.id).all<{ voter: string }>();
    const voted = new Set(votes.map((v) => v.voter));
    const content = `[Poll reminder] You have not voted yet: ${row.question}\n\n` +
      `${(JSON.parse(row.options) as string[]).map((o) => `- ${o}`).join("\n")}\n\n` +
      `Poll ID: ${row.id}\nCloses: in ${duration((Date.parse(row.closes_at) - now) / 60_000)} (${row.closes_at})\n` +
      "Sent automatically, only to you. The message this one answers explains how to vote.";
    // One by one and unlisted, so that not even the creator learns who has not voted.
    for (const voter of (JSON.parse(row.voters) as string[]).filter((v) => active.has(v) && !voted.has(v))) {
      await sendNotice(env, row.creator, voter, content, row.message_id)
        .catch((error) => console.error("could not remind voter", row.id, error));
    }
  }
}

/** Closes every poll whose time is up. Runs every minute. */
export async function closeDuePolls(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM polls WHERE closed_at IS NULL AND closes_at <= ? LIMIT 50")
    .bind(new Date().toISOString()).all<{ id: string }>();
  for (const { id } of results) {
    await close(env, id).catch((error) => console.error("could not announce poll result", id, error));
  }
}
