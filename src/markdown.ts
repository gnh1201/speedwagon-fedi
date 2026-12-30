import MarkdownIt from "markdown-it";

// Messages are written by others, so the result must be safe to insert into the admin page: HTML in the text is
// escaped, links lead only to other sites, and images, which would tell their server who is reading, become links.
const markdown = new MarkdownIt({ html: false, linkify: true, breaks: true });
markdown.disable("image");
markdown.linkify.set({ fuzzyLink: false, fuzzyEmail: false }); // only what is written as a full URL
markdown.validateLink = (url) => /^(https?:\/\/|mailto:)/i.test(url.trim());

markdown.renderer.rules.link_open = (tokens, i, options, _env, self) => {
  const href = tokens[i].attrGet("href") ?? "";
  tokens[i].attrSet("title", href); // where it really leads, whatever its text says
  tokens[i].attrSet("target", "_blank");
  tokens[i].attrSet("rel", "noopener noreferrer");
  return self.renderToken(tokens, i, options);
};

// Column alignment would be an inline style, which the page's Content-Security-Policy refuses.
for (const cell of ["th_open", "td_open"]) {
  markdown.renderer.rules[cell] = (tokens, i) => `<${tokens[i].tag}>`;
}

/** The content as HTML, or null if it is of a type that is not meant to be read as Markdown. */
export const markdownToHtml = (content: string, mediaType: string): string | null =>
  /^text\/(plain|(x-)?markdown)$/i.test(mediaType) ? markdown.render(content) : null;
