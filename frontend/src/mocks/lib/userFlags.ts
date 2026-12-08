import { localCollection } from './collection'

/** Флаги блокировки пользователей платформы. Ключ совпадает с прежним хранилищем admin-user-flags. */
export const userFlags = localCollection<{ id: string; blocked: boolean }>('admin-user-flags', () => [])

export const isUserBlocked = (id: string) => userFlags.find(id)?.blocked === true
