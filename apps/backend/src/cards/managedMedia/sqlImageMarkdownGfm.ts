import type { Nodes as MarkdownNode, Root as MarkdownRoot } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { HttpError } from "../../shared/errors";

const maximumNesting = 64;

export function assertConvertibleTree(tree: MarkdownRoot): boolean {
  let hasDefinition = false;
  const pending: Array<{ node: MarkdownNode; depth: number }> = [
    { node: tree, depth: 0 },
  ];
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!;
    if (depth > maximumNesting) {
      throw new HttpError(
        400,
        `Managed image Markdown exceeds ${maximumNesting} nested elements. Reduce the card side's nesting and retry.`,
        "MARKDOWN_COMPLEXITY_LIMIT_EXCEEDED",
      );
    }
    hasDefinition ||= node.type === "definition";
    if ("children" in node) {
      for (const child of node.children) {
        pending.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return hasDefinition;
}

export const gfmParser = unified()
  // The GFM autolink transform visits the tree recursively during parse.
  .data("fromMarkdownExtensions", [{ transforms: [(tree) => { assertConvertibleTree(tree); }] }])
  .use(remarkParse)
  .use(remarkGfm);
