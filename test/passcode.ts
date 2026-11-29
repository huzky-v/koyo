import { createSession, hashPasscode, PASSCODE_KEY, SESSION_COOKIE } from "../src/passcode";
import { createTestDb } from "./d1";

export const PASSCODE = "open sesame 1";
export const HASH = hashPasscode(PASSCODE, 4);
export const COOKIE = `${SESSION_COOKIE}=${(await createSession(HASH)).value}`;

/** A test database with the passcode hash `koyo` would have stored. D1 statements here run synchronously. */
export function createProtectedDb(): D1Database {
  const db = createTestDb();
  void db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").bind(PASSCODE_KEY, HASH).run();
  return db;
}
