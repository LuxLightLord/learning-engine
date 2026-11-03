import os from "node:os";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { supabase } from "../supabase.ts";

const text = (t: string) => [{ type: "text" as const, text: t }];

export const saveTestRecord = defineTool({
	name: "save_test_record",
	label: "Save test record",
	description: "Save a short text as a test record in the Supabase table test_records (records which machine saved it).",
	parameters: Type.Object({
		text: Type.String({ description: "The text to save" }),
	}),
	async execute(_id, params) {
		const { data, error } = await supabase
			.from("test_records")
			.insert({ text: params.text, machine: os.hostname() })
			.select()
			.single();
		if (error) throw new Error(`Supabase insert failed: ${error.message}`);
		return { content: text(`Saved test record ${data.id} at ${data.created_at}.`), details: data };
	},
});

export const listTestRecords = defineTool({
	name: "list_test_records",
	label: "List test records",
	description: "List all test records in the Supabase table test_records, newest first.",
	parameters: Type.Object({}),
	async execute() {
		const { data, error } = await supabase
			.from("test_records")
			.select("id, text, machine, created_at")
			.order("created_at", { ascending: false });
		if (error) throw new Error(`Supabase select failed: ${error.message}`);
		const lines = data.map((r) => `- ${r.created_at} [${r.machine ?? "?"}] ${r.text}`);
		return { content: text(lines.length ? lines.join("\n") : "(no test records)"), details: data };
	},
});
