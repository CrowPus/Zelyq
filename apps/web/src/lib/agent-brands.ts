import type { Brand } from "../components/brand-shapes";

/** The AI agents that can work through Zelyq's gateway (Agents), for the welcome page and the sidebar card. */
export const AGENT_BRANDS: Array<{ brand: Brand; name: string }> = [
  { brand: "claudecode", name: "Claude Code" },
  { brand: "openai", name: "Codex" },
  { brand: "cursor", name: "Cursor" },
  { brand: "geminicli", name: "Gemini CLI" },
  { brand: "vscode", name: "VS Code" },
];
