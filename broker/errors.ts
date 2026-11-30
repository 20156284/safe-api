/** detail 只能來自配置（接口名、欄位路徑），不能帶上游回應或憑證內容。 */
export class SafeError extends Error {
	constructor(
		readonly code: string,
		readonly detail?: string,
	) {
		super(detail ? `${code}: ${detail}` : code);
	}
}
