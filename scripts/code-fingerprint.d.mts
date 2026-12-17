export const ROOT: string;
export const GROUPS: Record<"server" | "web", string[]>;
export function fingerprint(group: "server" | "web"): string;
export function codeVersion(): { server: string; web: string };
