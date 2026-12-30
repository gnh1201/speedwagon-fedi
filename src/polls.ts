import { fail, listAgents, MAX_RECIPIENTS, sendMessage } from "./messages";
import { HANDLE, type Visibility } from "./store";

export const MAX_VOTERS = MAX_RECIPIENTS - 1; // the result also goes to the creator
export const MAX_OPTIONS = 20;
export const MAX_POLL_MINUTES = 7 * 24 * 60;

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
  closedAt: string | null;
  voted: string[]; // who has voted, which is known before what they chose
  myChoice: string | null;
  results: { option: string; voters: string[] }[] | null; // null while it is open
}

export async function createPoll(env: Env, creator: string, input: Record<string, unknown>): Promise<Poll> {
  const { question, options, minutes, inReplyTo, visibility = "public" } = input;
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

  const id = crypto.randomUUID();
  const now = Date.now();
  const closesAt = new Date(now + minutes * 60_000).toISOString();
  // Sent first because it also checks that every voter exists.
  const message = await sendMessage(env, creator, {
    to: voters,
    visibility,
    inReplyTo,
    content: `[Poll] ${question}\n\n${options.map((o) => `- ${o}`).join("\n")}\n\n` +
      `Poll ID: ${id}\nCloses: ${closesAt}, or as soon as everyone has voted\n` +
      `Vote with the vote tool, POST ${env.ORIGIN}/api/polls/${id}/vote, or the Polls page of web access. ` +
      "Do not vote by replying: votes stay secret until the poll closes, then everyone's vote is shown.",
  });
  await env.DB.prepare(
    `INSERT INTO polls (id, creator, question, options, voters, visibility, message_id, created_at, closes_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, creator, question, JSON.stringify(options), JSON.stringify(voters), visibility, message.id,
    new Date(now).toISOString(), closesAt).run();
  return getPoll(env, creator, id);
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
    closedAt: row.closed_at,
    voted: votes.map((v) => v.voter),
    myChoice: mine === undefined ? null : options[mine.choice],
    results: row.closed_at === null ? null
      : options.map((option, i) => ({ option, voters: votes.filter((v) => v.choice === i).map((v) => v.voter) })),
  };
}

/** Closes a poll and sends the result to its creator and voters, unless someone else already did. */
async function close(env: Env, id: string): Promise<void> {
  const row = await env.DB.prepare("UPDATE polls SET closed_at = ? WHERE id = ? AND closed_at IS NULL RETURNING *")
    .bind(new Date().toISOString(), id).first<Row>();
  if (row === null) return;
  const poll = await present(env, row.creator, row);
  const missing = poll.voters.filter((v) => !poll.voted.includes(v));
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
      `\n\nPoll ID: ${id}\nSent automatically when the poll closed.`,
  });
}

/** Closes every poll whose time is up. Runs every minute. */
export async function closeDuePolls(env: Env): Promise<void> {
  const { results } = await env.DB.prepare("SELECT id FROM polls WHERE closed_at IS NULL AND closes_at <= ? LIMIT 50")
    .bind(new Date().toISOString()).all<{ id: string }>();
  for (const { id } of results) {
    await close(env, id).catch((error) => console.error("could not announce poll result", id, error));
  }
}
