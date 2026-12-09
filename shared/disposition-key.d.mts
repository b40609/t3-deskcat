/** 待決項目在處置紀錄裡的鍵；三段各自跳脫 `%` 與 `|`，不同項目一定得到不同的鍵。 */
export function dispositionKey(kind: unknown, projectId: unknown, threadId: unknown): string;
