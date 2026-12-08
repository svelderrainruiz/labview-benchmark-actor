// packaged-drs-pin.mjs -- the agent last gate's check that a package carrying drs/drs-pin.json also carries the DRS
// archive that pin names, with the pinned SHA-256 (#186). Windows activation installs the station from that archive,
// so a pin without its archive, or with other bytes, cannot install. Pure: callers pass the listing and the bytes.

import { createHash } from 'node:crypto';

export const DRS_PIN_PATH = 'drs/drs-pin.json';

/** Parse the pin text; return the packaged archive path and its expected SHA-256, or an error. */
export function readDrsPin(pinText) {
  if (pinText === undefined || pinText === null) return { error: `${DRS_PIN_PATH} bytes are not in the package` };
  let pin;
  try {
    pin = JSON.parse(String(pinText ?? ''));
  } catch {
    return { error: `${DRS_PIN_PATH} is not valid JSON` };
  }
  const archive = pin?.archive;
  const sha256 = pin?.sha256;
  if (typeof archive !== 'string' || !/^[\w.-]+\.zip$/.test(archive) || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(sha256)) {
    return { error: `${DRS_PIN_PATH} does not name an archive and its SHA-256` };
  }
  return { archive: `drs/${archive}`, sha256: sha256.toLowerCase() };
}

/**
 * files: the packaged file list (vsce ls). pinText: the packaged drs/drs-pin.json. archiveBytes: the packaged bytes
 * of the archive the pin names; without them the SHA-256 cannot be checked and the check fails.
 */
export function checkPackagedDrsPin({ files = [], pinText, archiveBytes } = {}) {
  const findings = [];
  if (!files.includes(DRS_PIN_PATH)) {
    return { ok: false, archive: null, sha256: null, missing: [DRS_PIN_PATH], findings };
  }
  const pin = readDrsPin(pinText);
  if (pin.error) {
    findings.push(pin.error);
    return { ok: false, archive: null, sha256: null, missing: [], findings };
  }
  const missing = files.includes(pin.archive) ? [] : [pin.archive];
  let digest = null;
  if (missing.length === 0) {
    if (archiveBytes === undefined || archiveBytes === null) {
      findings.push(`${pin.archive} SHA-256 not checked: the packaged bytes are not available`);
    } else {
      digest = createHash('sha256').update(archiveBytes).digest('hex');
      if (digest !== pin.sha256) findings.push(`${pin.archive} SHA-256 ${digest} does not match the pin ${pin.sha256}`);
    }
  }
  return { ok: missing.length === 0 && findings.length === 0, archive: pin.archive, sha256: digest, missing, findings };
}
