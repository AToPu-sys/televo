// Televo Web has no Secret Chats until it is linked as a device (Televo
// Protocol 1.0, section 13). Same API as protocolChat.ts, doing nothing.
import { parseChatBody } from "./protocol/conversation";

export const PROTOCOL_SEND_ENABLED = false;
export const isProtocolBody = (body: string | null | undefined) => !!body && parseChatBody(body) !== null;
export function resetProtocolEngine(): void {}
export async function protocolVersionOf(): Promise<number> {
  return 0;
}
export async function everyoneCanReceive(): Promise<boolean> {
  return false;
}
export async function encryptProtocolMessage(): Promise<string> {
  throw new Error("Secret Chats are not available on the web yet");
}
export async function decryptProtocolMessage(): Promise<string | null> {
  return null;
}
