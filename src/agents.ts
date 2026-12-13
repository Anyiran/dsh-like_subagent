/**
 * Agent presets - markdown files with YAML frontmatter describing a child's
 * system prompt, tool allowlist and model.
 *
 * Discovery mirrors pi's other resources:
 *   - `~/.pi/agent/agents/*.md`         (user scope)
 *   - `<project>/.pi/agents/*.md`       (project scope, nearest ancestor)
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentScope = "user" | "project" | "both";

export interface AgentPreset {
	name: string;
	description: string;
	tools?: string[];
	model?: string;
	systemPrompt: string;
	source: "user" | "project";
	filePath: string;
}

type Frontmatter = {
	name?: unknown;
	description?: unknown;
	tools?: unknown;
	model?: unknown;
};

function parseToolList(value: unknown): string[] | undefined {
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const tools = raw
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter(Boolean);
	return tools.length > 0 ? tools : undefined;
}

function loadFromDir(dir: string, source: "user" | "project"): AgentPreset[] {
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return [];
	}
	const presets: AgentPreset[] = [];
	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;
		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}
		const { frontmatter, body } = parseFrontmatter<Frontmatter>(content);
		if (typeof frontmatter.name !== "string" || typeof frontmatter.description !== "string") continue;
		presets.push({
			name: frontmatter.name,
			description: frontmatter.description,
			tools: parseToolList(frontmatter.tools),
			model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
			systemPrompt: body.trim(),
			source,
			filePath,
		});
	}
	return presets;
}

function isDirectory(candidate: string): boolean {
	try {
		return fs.statSync(candidate).isDirectory();
	} catch {
		return false;
	}
}

function findProjectAgentsDir(cwd: string): string | null {
	let current = cwd;
	for (;;) {
		const candidate = path.join(current, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;
		const parent = path.dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentPreset[] {
	const userDir = path.join(getAgentDir(), "agents");
	const projectDir = findProjectAgentsDir(cwd);
	const user = scope === "project" ? [] : loadFromDir(userDir, "user");
	const project = scope === "user" || !projectDir ? [] : loadFromDir(projectDir, "project");
	const byName = new Map<string, AgentPreset>();
	if (scope === "project") {
		for (const preset of project) byName.set(preset.name, preset);
	} else if (scope === "user") {
		for (const preset of user) byName.set(preset.name, preset);
	} else {
		for (const preset of user) byName.set(preset.name, preset);
		for (const preset of project) byName.set(preset.name, preset);
	}
	return [...byName.values()];
}

export function findAgent(cwd: string, name: string, scope: AgentScope): AgentPreset | undefined {
	return discoverAgents(cwd, scope).find((preset) => preset.name === name);
}

export function formatAgentList(presets: AgentPreset[]): string {
	if (presets.length === 0) return "none";
	return presets.map((preset) => `${preset.name} (${preset.source}): ${preset.description}`).join("; ");
}
