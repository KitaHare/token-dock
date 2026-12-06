import { shell } from 'electron';

export async function openReleasePage(): Promise<boolean> {
  try {
    await shell.openExternal('https://github.com/weit0529/token-dock/releases/latest');
    return true;
  } catch {
    return false;
  }
}
