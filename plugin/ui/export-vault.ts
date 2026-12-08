import { Notice } from "obsidian";
import { VaultKeys } from "../../core/crypto.ts";
import { formatUserError } from "../plumbing/errors.ts";
import { writeExportedFile } from "../plumbing/export-writer.ts";
import { Transport } from "../sync/transport.ts";
import { exportDecryptedVault } from "../sync/recovery.ts";

type ExportVaultHost = {
  keys: VaultKeys | null;
  transport: Transport | null;
};

export async function exportVaultFlow(host: ExportVaultHost, targetDir: string): Promise<void> {
  if (!host.keys || !host.transport) throw new Error("vault must be unlocked before export");
  const normalizedTarget = targetDir.trim();
  if (!normalizedTarget) throw new Error("target directory is required");
  new Notice("Geode: export started");
  try {
    const result = await exportDecryptedVault(normalizedTarget, {
      transport: host.transport,
      keys: host.keys,
      write: writeExportedFile,
    });
    new Notice(`Geode: exported ${result.exportedFiles} files`);
  } catch (error) {
    new Notice(`Geode: export failed. ${formatUserError(error)}`);
    throw error;
  }
}
