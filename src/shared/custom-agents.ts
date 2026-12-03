// The agents of Claude Code you wrote yourself (.claude/agents of a project, ~/.claude/agents), which a new session can
// run as from the start: `claude --agent <name>`. The daemon reads them (daemon/custom-agents.ts); the panel of a new
// session lists them. No Node module here: the page uses it too.

/** A name Forchetta can pass to claude: the `name` of the file, which for Claude Code cannot have ":". */
export const CUSTOM_AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface CustomAgent {
  /** The `name` of its frontmatter: what `claude --agent` takes. */
  name: string;
  description: string;
  /** In .claude/agents of the folder or of one above it (up to the root of its repository, if it is in one); or in yours. */
  scope: 'project' | 'user';
  /** Its file. */
  path: string;
}

export interface CustomAgents {
  /** The folder as the panel wrote it: the answer is for that one only. */
  asked: string;
  agents: CustomAgent[];
  /** The `agent` of the settings of Claude Code: the one a session runs as when you choose none. */
  preset?: string;
}
