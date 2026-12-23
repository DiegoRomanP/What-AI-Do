export async function lastUserStep(transcriptPath: string | undefined): Promise<string | undefined> {
  if (!transcriptPath) return;
  try {
    const text = await Bun.file(transcriptPath).text();
    const at = text.lastIndexOf('"type":"USER_INPUT"');
    if (at < 0) return;
    const end = text.indexOf("\n", at);
    const line = text.slice(text.lastIndexOf("\n", at) + 1, end < 0 ? undefined : end);
    const step = (JSON.parse(line) as { step_index?: unknown }).step_index;
    return Number.isInteger(step) ? `step-${step}` : undefined;
  } catch {
    return;
  }
}
