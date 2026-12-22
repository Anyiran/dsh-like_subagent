/**
 * Child-session extension factory.
 *
 * Every in-process child loads the same subsystem, bound to its own identity,
 * so nested delegation joins one runtime and one tree. Kept in its own module so
 * providers can import it without pulling in the runtime's manager instance.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerDelegationGuidance } from "./guidance.ts";
import type { MemberRecord, SubagentRuntime } from "./runtime.ts";
import { registerSubagentTools } from "./tools.ts";

/** Bind a child session into the shared runtime and register its tools. */
export function childExtensionFactory(runtime: SubagentRuntime, node: MemberRecord) {
	return (pi: ExtensionAPI): void => {
		runtime.registerChild(node, pi);
		registerSubagentTools(pi, runtime);
		registerDelegationGuidance(pi, runtime);
	};
}
