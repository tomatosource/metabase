import { useDisclosure } from "@mantine/hooks";
import {
	Alert,
	Button,
	Flex,
	Icon,
	Modal,
	Stack,
	Text,
	Textarea,
	TextInput,
	Tooltip,
} from "metabase/ui";
import type Field from "metabase-lib/v1/metadata/Field";
import type Table from "metabase-lib/v1/metadata/Table";
import type Question from "metabase-lib/v1/Question";
import type NativeQuery from "metabase-lib/v1/queries/NativeQuery";
import { useEffect, useMemo, useState } from "react";
import { t } from "ttag";

const API_KEY_STORAGE_KEY = "metabase.openai.apiKey";
const PREPROMPT_STORAGE_KEY = "metabase.openai.preprompt";
const MAX_TABLES = 500;
const MAX_COLUMNS_PER_TABLE = 100;
const DEFAULT_PREPROMPT = `You write postgres SQL for the connected database. Return a single statement without explanations or Markdown.

some terms we use:

be might refer to business entity
orgs are organisations

where possible use the primary table to the request as the basis for the query. only query the public schema.
`;

interface NativeQueryAiButtonProps {
	question: Question;
	query: NativeQuery;
	onApplySql: (sql: string) => void;
	className?: string;
}

const readFromStorage = (key: string, fallback = ""): string => {
	try {
		return localStorage.getItem(key) ?? fallback;
	} catch (error) {
		console.error("Unable to read from localStorage", error);
		return fallback;
	}
};

const writeToStorage = (key: string, value: string) => {
	try {
		localStorage.setItem(key, value);
	} catch (error) {
		console.error("Unable to write to localStorage", error);
	}
};

const summarizeColumns = (table: Table) =>
	table
		.getFields()
		.slice(0, MAX_COLUMNS_PER_TABLE)
		.map((field: Field) => {
			const rawName = field.name || field.display_name;
			const type = field.base_type || field.effective_type || "unknown";
			return `${rawName} (${type})`;
		})
		.join(", ");

const tableIdentifier = (table: Table) => {
	const schema = table.schema_name || table.schema?.name;
	const name = table.name || table.display_name;
	return schema ? `${schema}.${name}` : `${name}`;
};

const summarizeTable = (table: Table) => {
	const name = tableIdentifier(table);
	const columns = table
		.getFields()
		.slice(0, MAX_COLUMNS_PER_TABLE)
		.map((field: Field) => {
			const rawName = field.name || field.display_name;
			const type = field.base_type || field.effective_type || "unknown";
			return `${name}.${rawName} (${type})`;
		});

	return ["// " + name, ...columns].join("\n");
};

const collectTableIdSummaries = (tables: Table[]) => {
	const withTableId = new Set<string>();
	const withPlainId = new Set<string>();

	tables.forEach((table) => {
		const name = tableIdentifier(table);
		const fields = table.getFields();

		fields.forEach((field) => {
			const fieldName = (field.name || "").toLowerCase();
			if (fieldName === "id") {
				withPlainId.add(name);
			} else if (fieldName.endsWith("_id")) {
				withTableId.add(name);
			}
		});
	});

	return {
		withTableId: Array.from(withTableId).sort(),
		withPlainId: Array.from(withPlainId).sort(),
	};
};

const collectForeignKeys = (tables: Table[]) => {
	const fks: string[] = [];

	tables.forEach((table) => {
		const tableName = tableIdentifier(table);
		const fields = table.getFields();

		fields.forEach((field) => {
			const targetFieldId = field.fk_target_field_id;
			if (!targetFieldId) {
				return;
			}

			const targetField = field.metadata?.field?.(targetFieldId);
			const targetTable = targetField?.table;
			const targetTableName = targetTable
				? tableIdentifier(targetTable)
				: "unknown_table";
			const targetFieldName =
				targetField?.name || targetField?.display_name || "unknown_column";

			fks.push(
				`${tableName}.${field.name || "unknown_column"} -> ${targetTableName}.${targetFieldName}`,
			);
		});
	});

	return fks;
};

const summarizeSchema = (question: Question): string => {
	const database = question.database();
	if (!database) {
		return "";
	}

	const tables = database.getTables();
	if (!tables || tables.length === 0) {
		return "";
	}

	const limitedTables = tables.slice(0, MAX_TABLES);
	const tableSummaries = limitedTables.map(summarizeTable).join("\n\n");

	const { withTableId, withPlainId } = collectTableIdSummaries(limitedTables);
	const fkSummaries = collectForeignKeys(limitedTables);

	const formatList = (items: string[]) =>
		items.length ? items.join(", ") : "none";

	const fkSection = fkSummaries.length ? fkSummaries.join("\n") : "none";

	return [
		tableSummaries,
		`Tables with id columns named like table_id: ${formatList(withTableId)}`,
		`Tables with just "id": ${formatList(withPlainId)}`,
		`FKs: ${fkSection}`,
	].join("\n\n");
};

export const NativeQueryAiButton = ({
	question,
	query,
	onApplySql,
	className,
}: NativeQueryAiButtonProps) => {
	const [isModalOpen, { open: openModal, close: closeModal }] =
		useDisclosure(false);
	const [apiKey, setApiKey] = useState(() =>
		readFromStorage(API_KEY_STORAGE_KEY, ""),
	);
	const [preprompt, setPreprompt] = useState(() =>
		readFromStorage(PREPROMPT_STORAGE_KEY, DEFAULT_PREPROMPT),
	);
	const [plainRequest, setPlainRequest] = useState("");
	const [queryError, setQueryError] = useState("");
	const [generatedSql, setGeneratedSql] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [isLoading, setIsLoading] = useState(false);

	const schemaSummary = useMemo(() => summarizeSchema(question), [question]);

	const engineName = query.engine() ?? "SQL";
	const databaseName = question.database()?.displayName() ?? t`the database`;

	useEffect(() => {
		if (isModalOpen) {
			setPlainRequest(query.queryText());
			setGeneratedSql("");
			setQueryError("");
			setError(null);
		}
	}, [isModalOpen, query]);

	const extractText = (payload: any): string | null => {
		// Try new Responses API shape
		const responsesText = payload?.output?.at?.(0)?.content?.at?.(0)?.text;
		if (responsesText) {
			return responsesText;
		}

		// Fallback to Chat Completions shape
		const choicesText =
			payload?.choices?.[0]?.message?.content ??
			payload?.choices?.[0]?.message?.content?.at?.(0)?.text;

		return choicesText ?? null;
	};

	const runOpenAI = async (messages: { role: string; content: string }[]) => {
		if (!apiKey.trim()) {
			throw new Error(t`Add an OpenAI API key first.`);
		}

		const response = await fetch("https://api.openai.com/v1/responses", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				model: "gpt-5.2",
				input: messages,
				temperature: 0.2,
			}),
		});

		if (!response.ok) {
			throw new Error(
				t`OpenAI returned an error: ${response.status} ${response.statusText}`,
			);
		}

		const payload = await response.json();
		const content = extractText(payload);

		if (!content) {
			throw new Error(t`OpenAI response was empty.`);
		}

		return content;
	};

	const handleGenerate = async () => {
		const request = plainRequest.trim();
		if (!request) {
			setError(t`Describe what you want to query first.`);
			return;
		}

		setIsLoading(true);
		setError(null);

		const systemMessage = (preprompt || DEFAULT_PREPROMPT).trim();
		const userMessage = [
			`Connected database: ${databaseName}`,
			schemaSummary ? `Schema:\n${schemaSummary}` : null,
			`Write a ${engineName} query for this request: ${request}`,
			`Respond with only SQL.`,
		]
			.filter(Boolean)
			.join("\n\n");

		try {
			const content = await runOpenAI([
				{ role: "system", content: systemMessage },
				{ role: "user", content: userMessage },
			]);
			setGeneratedSql(content);
		} catch (exception: any) {
			setError(
				exception?.message ?? t`Something went wrong talking to OpenAI.`,
			);
		} finally {
			setIsLoading(false);
		}
	};

	const handleFixQuery = async () => {
		const currentSql = query.queryText().trim();
		if (!currentSql) {
			setError(t`Write a query first so it can be fixed.`);
			return;
		}

		const errorText = queryError.trim();
		if (!errorText) {
			setError(t`Provide the error message from the database to fix the query.`);
			return;
		}

		setIsLoading(true);
		setError(null);

		const systemMessage = (preprompt || DEFAULT_PREPROMPT).trim();
		const userMessage = [
			`Connected database: ${databaseName}`,
			schemaSummary ? `Schema:\n${schemaSummary}` : null,
			`SQL engine: ${engineName}`,
			`Current SQL (with issues):\n${currentSql}`,
			`Database error:\n${errorText}`,
			`Fix the SQL so it runs. Respond with only corrected SQL.`,
		]
			.filter(Boolean)
			.join("\n\n");

		try {
			const content = await runOpenAI([
				{ role: "system", content: systemMessage },
				{ role: "user", content: userMessage },
			]);
			setGeneratedSql(content);
		} catch (exception: any) {
			setError(
				exception?.message ?? t`Something went wrong talking to OpenAI.`,
			);
		} finally {
			setIsLoading(false);
		}
	};

	const handleApplySql = () => {
		if (generatedSql) {
			onApplySql(generatedSql);
			closeModal();
		}
	};

	return (
		<>
			<Tooltip label={t`Generate SQL with ChatGPT`}>
				<Button
					variant="subtle"
					className={className}
					p={0}
					leftSection={<Icon name="sparkles" size={18} />}
					onClick={openModal}
				/>
			</Tooltip>

			<Modal
				opened={isModalOpen}
				onClose={closeModal}
				title={t`Generate SQL with ChatGPT`}
				size="lg"
			>
				<Stack gap="md">
					<TextInput
						label={t`OpenAI API key`}
						placeholder="sk-..."
						type="password"
						value={apiKey}
						onChange={(event) => {
							const value = event.target.value;
							setApiKey(value);
							writeToStorage(API_KEY_STORAGE_KEY, value);
						}}
						data-testid="openai-api-key-input"
					/>

					<Textarea
						label={t`Pre-prompt`}
						description={t`We prepend this before every request.`}
						minRows={3}
						value={preprompt}
						onChange={(event) => {
							const value = event.target.value;
							setPreprompt(value);
							writeToStorage(PREPROMPT_STORAGE_KEY, value);
						}}
					/>

					<Textarea
						label={t`Plain language request`}
						minRows={3}
						value={plainRequest}
						placeholder={t`Describe the question you want to ask in plain English`}
						onChange={(event) => setPlainRequest(event.target.value)}
					/>

					<Textarea
						label={t`Database error (for fixing queries)`}
						minRows={3}
						value={queryError}
						placeholder={t`Paste the error message you saw when running the SQL`}
						onChange={(event) => setQueryError(event.target.value)}
					/>

					{error && (
						<Alert color="error" data-testid="openai-error-alert">
							{error}
						</Alert>
					)}

					{generatedSql && (
						<Textarea
							label={t`Proposed SQL`}
							minRows={4}
							value={generatedSql}
							onChange={(event) => setGeneratedSql(event.target.value)}
						/>
					)}

					{!generatedSql && (
						<Text c="text-medium">
							{schemaSummary
								? t`Schema details will be included in the prompt.`
								: t`We will generate SQL without schema details because none are available for this database.`}
						</Text>
					)}

					<Flex justify="space-between" gap="sm">
						<Button variant="subtle" onClick={closeModal}>
							{t`Close`}
						</Button>
						<Flex gap="sm">
							{generatedSql && (
								<Button onClick={handleApplySql} variant="filled">
									{t`Use in editor`}
								</Button>
							)}
							<Button loading={isLoading} variant="light" onClick={handleFixQuery}>
								{t`Fix query`}
							</Button>
							<Button loading={isLoading} onClick={handleGenerate}>
								{t`Generate SQL`}
							</Button>
						</Flex>
					</Flex>
				</Stack>
			</Modal>
		</>
	);
};
