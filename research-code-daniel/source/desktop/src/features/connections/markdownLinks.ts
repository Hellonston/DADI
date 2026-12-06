import { parseIntegrationLink } from "./navigationTarget";

const prefix = "#harness-action=";
type Node = {
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

// Preserve validated app links through the existing Markdown URL sanitizer.
export function harnessMarkdownLinks() {
  return (tree: Node) => {
    const visit = (node: Node) => {
      const href = node.properties?.href;
      if (
        node.tagName === "a" &&
        typeof href === "string" &&
        parseIntegrationLink(href)
      )
        node.properties!.href = `${prefix}${encodeURIComponent(href)}`;
      node.children?.forEach(visit);
    };
    visit(tree);
  };
}

export function appMarkdownHref(href: string | undefined) {
  if (!href?.startsWith(prefix)) return href;
  try {
    const url = decodeURIComponent(href.slice(prefix.length));
    return parseIntegrationLink(url) ? url : undefined;
  } catch {
    return undefined;
  }
}
