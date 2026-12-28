/** Plain text only. Remove control strings before stripping stray control bytes. */
export function safeText(text: string): string {
	return text
		.replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x90\x98\x9c-\x9f\r\n]*(?:\x07|\x1b\\|\x9c)?/gu, "")
		.replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/gu, "")
		.replace(/\r\n?|[\u2028\u2029]/gu, "\n")
		.replace(/\t/g, "   ")
		.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "")
		.replace(/\p{Cs}/gu, "�");
}

export function safeLine(text: string): string {
	return safeText(text).replace(/\s+/gu, " ").trim();
}
