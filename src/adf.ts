// Atlassian Document Format (ADF) to plain text, for comment bodies.

interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  content?: AdfNode[];
}

const BLOCKS = new Set([
  "paragraph",
  "heading",
  "blockquote",
  "codeBlock",
  "listItem",
  "bulletList",
  "orderedList",
  "panel",
  "rule",
  "table",
  "tableRow",
  "mediaSingle",
  "mediaGroup",
  "expand",
]);

function walk(node: AdfNode, out: string[]): void {
  switch (node.type) {
    case "text":
      out.push(node.text ?? "");
      return;
    case "hardBreak":
      out.push("\n");
      return;
    case "mention":
      out.push(String(node.attrs?.text ?? "@someone"));
      return;
    case "emoji":
      out.push(String(node.attrs?.text ?? node.attrs?.shortName ?? ""));
      return;
    case "inlineCard":
    case "blockCard":
      out.push(String(node.attrs?.url ?? "[link]"));
      return;
    case "media":
      out.push("[attachment]");
      return;
    case "status":
      out.push(`[${String(node.attrs?.text ?? "")}]`);
      return;
    case "date":
      out.push(new Date(Number(node.attrs?.timestamp ?? 0)).toISOString().slice(0, 10));
      return;
  }
  for (const child of node.content ?? []) walk(child, out);
  if (node.type && BLOCKS.has(node.type)) out.push("\n");
}

export function adfToText(doc: unknown): string {
  if (doc == null) return "";
  if (typeof doc === "string") return doc;
  const out: string[] = [];
  walk(doc as AdfNode, out);
  return out
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
