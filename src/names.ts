/** Tool names registered by this extension in every session of a subagent tree. */
export const SUBAGENT_TOOL_NAMES = [
	"subagent_run",
	"subagent_wait",
	"subagent_list",
	"subagent_message",
	"subagent_interrupt",
	"subagent_close",
	"subagent_select_model",
] as const;

export type SubagentToolName = (typeof SUBAGENT_TOOL_NAMES)[number];
