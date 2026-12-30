export function isPrimaryGroupManager(primaryJid: string | null, senderJid: string): boolean
export function hasDelegatedPermission(rows: Array<{customer_id:number;group_jid:string;phone_jid:string;permission_key:string}>, customerId:number, groupJid:string, senderJid:string, permission:string): boolean
export function canManageDelegatedPermissions(primaryJid: string | null, actorJid: string): boolean
