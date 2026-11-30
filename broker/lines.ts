/** 按行讀取子程序或 stdin 的輸出（JSON Lines）。 */
export async function* readLines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const chunk of stream) {
		buffer += decoder.decode(chunk, { stream: true });
		const lines = buffer.split("\n");
		buffer = lines.pop() ?? "";
		yield* lines.filter(line => line.trim() !== "");
	}
}
