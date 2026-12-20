import type { DatabaseSync } from 'node:sqlite';
import { toNumber } from '../db/connection.js';

type RowRecord = Record<string, unknown>;

function isFiniteEmbedding(raw: unknown): raw is Uint8Array {
  if (!(raw instanceof Uint8Array) || raw.byteLength < 4 || raw.byteLength % 4 !== 0 || raw.byteLength > 8192) {
    return false;
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  for (let off = 0; off < raw.byteLength; off += 4) {
    if (!Number.isFinite(view.getFloat32(off, true))) return false;
  }
  return true;
}

export function planPeople(db: DatabaseSync, faces: Iterable<RowRecord>, media: Map<number, number>) {
  const matches = new Map<number, { oldId: number; oldPerson: number; id: number | bigint; person_id: number | bigint | null }>();
  const matchedFaceIds = new Set<number>();
  const owners = new Map<number, Set<number>>();
  const oldToLiveOwners = new Map<number, Set<number>>();
  const selLiveFaces = db.prepare('SELECT id, person_id, box_x, box_y, box_w, box_h FROM media_faces WHERE media_id = ?');
  let index = 0;
  for (const bf of faces) {
    index++;
    const liveMediaId = media.get(toNumber(bf.media_id));
    const oldPid = toNumber(bf.person_id);
    if (!liveMediaId || !oldPid) continue;
    const bx = Number(bf.box_x), by = Number(bf.box_y), bw = Number(bf.box_w), bh = Number(bf.box_h);
    const bCx = bx + bw / 2;
    const bCy = by + bh / 2;
    const liveFaces = selLiveFaces.all(liveMediaId) as Array<{
      id: number | bigint;
      person_id: number | bigint | null;
      box_x: number;
      box_y: number;
      box_w: number;
      box_h: number;
    }>;

    let matchedLiveFace: (typeof liveFaces)[number] | null = null;
    let bestDist = 0.12;
    for (const lf of liveFaces) {
      if (matchedFaceIds.has(toNumber(lf.id))) continue;
      const dist = Math.hypot(bCx - (Number(lf.box_x) + Number(lf.box_w) / 2), bCy - (Number(lf.box_y) + Number(lf.box_h) / 2));
      if (dist <= bestDist) {
        bestDist = dist;
        matchedLiveFace = lf;
      }
    }

    if (!matchedLiveFace) continue;
    matchedFaceIds.add(toNumber(matchedLiveFace.id));
    matches.set(index, { oldId: toNumber(bf.id), oldPerson: oldPid, ...matchedLiveFace });
    const pid = toNumber(matchedLiveFace.person_id);
    if (!pid) continue;
    const group = owners.get(pid) ?? new Set<number>();
    group.add(oldPid);
    owners.set(pid, group);
    const liveTargets = oldToLiveOwners.get(oldPid) ?? new Set<number>();
    liveTargets.add(pid);
    oldToLiveOwners.set(oldPid, liveTargets);
  }
  const conflicts = new Set<number>();
  const conflictingPeople = new Set<number>();
  // Detect N-to-1 conflicts (multiple backup people merged into one live person)
  for (const [live, group] of owners) {
    if (group.size < 2) continue;
    conflicts.add(live);
    for (const old of group) conflictingPeople.add(old);
  }
  // Detect 1-to-N splits (one backup person whose matched faces belong to multiple live people)
  for (const [old, liveTargets] of oldToLiveOwners) {
    if (liveTargets.size < 2) continue;
    conflictingPeople.add(old);
    for (const live of liveTargets) conflicts.add(live);
  }
  // Pre-resolve unambiguous 1-to-1 backup->live person mappings so unmatched faces arriving earlier
  // never spawn a duplicate person and steal matched faces from the existing live person.
  const resolvedOldToLive = new Map<number, number>();
  for (const [old, liveTargets] of oldToLiveOwners) {
    if (conflictingPeople.has(old) || liveTargets.size !== 1) continue;
    const targetLive = liveTargets.values().next().value;
    if (targetLive !== undefined && !conflicts.has(targetLive)) {
      resolvedOldToLive.set(old, targetLive);
    }
  }
  return { matches, conflicts, conflictingPeople, resolvedOldToLive };
}

export function restorePeopleAndFaces(
  db: DatabaseSync,
  backupPeople: RowRecord[],
  backupFaces: Iterable<RowRecord>,
  oldToLiveMediaId: Map<number, number>,
  nowIso: string,
  touchedMediaIds: Set<number>,
  plan: ReturnType<typeof planPeople>,
  splitPeople = false,
  faceOrigins: RowRecord[] = [],
) {
  const oldPersonToLivePerson = new Map<number, number>(plan.resolvedOldToLive);
  let restoredPeople = 0;
  let restoredFaces = 0;


  const backupPersonById = new Map<number, { name: string | null; isHidden: number }>();
  for (const p of backupPeople) {
    backupPersonById.set(toNumber(p.id), {
      name: p.name === null ? null : String(p.name).trim() || null,
      isHidden: toNumber(p.is_hidden),
    });
  }

  const insPerson = db.prepare('INSERT INTO people (name, cover_face_id, is_hidden, created_at, updated_at) VALUES (?, NULL, ?, ?, ?)');
  const updPerson = db.prepare('UPDATE people SET name = COALESCE(?, name), is_hidden = ?, updated_at = ? WHERE id = ?');
  const updFacePerson = db.prepare('UPDATE media_faces SET person_id = ? WHERE id = ?');
  const insFace = db.prepare(
    'INSERT INTO media_faces (media_id, person_id, box_x, box_y, box_w, box_h, confidence, embedding, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const updPersonCover = db.prepare('UPDATE people SET cover_face_id = COALESCE(cover_face_id, ?) WHERE id = ?');

  const updatedLivePeople = new Set<number>();
  const restoredFaceMedia = new Set<number>();
  const incompleteFaceMedia = new Set<number>();
  const reboundFaces = new Map<number, { id: number; media: number }>();

  const getOrCreatePerson = (oldPid: number, meta: { name: string | null; isHidden: number }, existingPid: number | bigint | null) => {
    let targetLivePid = oldPersonToLivePerson.get(oldPid) ?? null;
    if (!targetLivePid && existingPid !== null) {
      targetLivePid = toNumber(existingPid);
      oldPersonToLivePerson.set(oldPid, targetLivePid);
    }
    if (!targetLivePid) {
      targetLivePid = toNumber(insPerson.run(meta.name, meta.isHidden, nowIso, nowIso).lastInsertRowid);
      oldPersonToLivePerson.set(oldPid, targetLivePid);
    }
    return targetLivePid;
  };

  let index = 0;
  for (const bf of backupFaces) {
    index++;
    const liveMediaId = oldToLiveMediaId.get(toNumber(bf.media_id));
    if (!liveMediaId) continue;
    const oldPid = bf.person_id === null ? null : toNumber(bf.person_id);
    if (!oldPid) continue;
    const bpMeta = backupPersonById.get(oldPid);
    if (!bpMeta) {
      incompleteFaceMedia.add(liveMediaId);
      continue;
    }

    const bx = Number(bf.box_x);
    const by = Number(bf.box_y);
    const bw = Number(bf.box_w);
    const bh = Number(bf.box_h);
    const matchedLiveFace = plan.matches.get(index);
    const split = plan.conflictingPeople.has(oldPid);
    if (split && !splitPeople) {
      incompleteFaceMedia.add(liveMediaId);
      continue;
    }
    let targetLivePid: number;
    if (matchedLiveFace) {
      targetLivePid = getOrCreatePerson(oldPid, bpMeta, split ? null : matchedLiveFace.person_id);
      updFacePerson.run(targetLivePid, toNumber(matchedLiveFace.id));
      if (faceOrigins.length) reboundFaces.set(toNumber(bf.id), { id: toNumber(matchedLiveFace.id), media: liveMediaId });
    } else if (
      isFiniteEmbedding(bf.embedding) &&
      Number.isFinite(bx) &&
      Number.isFinite(by) &&
      Number.isFinite(bw) &&
      Number.isFinite(bh) &&
      bw > 0 &&
      bh > 0 &&
      bx >= -0.5 &&
      by >= -0.5 &&
      bx <= 1.5 &&
      by <= 1.5
    ) {
      targetLivePid = getOrCreatePerson(oldPid, bpMeta, null);
      const faceIns = insFace.run(
        liveMediaId,
        targetLivePid,
        Math.max(0, Math.min(1, bx)),
        Math.max(0, Math.min(1, by)),
        Math.max(0.01, Math.min(1, bw)),
        Math.max(0.01, Math.min(1, bh)),
        Number.isFinite(Number(bf.confidence)) ? Number(bf.confidence) : 0.9,
        bf.embedding,
        nowIso,
      );
      const newFaceId = toNumber(faceIns.lastInsertRowid);
      if (faceOrigins.length) reboundFaces.set(toNumber(bf.id), { id: newFaceId, media: liveMediaId });
      updPersonCover.run(newFaceId, targetLivePid);
    } else {
      incompleteFaceMedia.add(liveMediaId);
      continue;
    }

    restoredFaces++;
    restoredFaceMedia.add(liveMediaId);
    if (!updatedLivePeople.has(targetLivePid)) {
      updPerson.run(bpMeta.name, bpMeta.isHidden, nowIso, targetLivePid);
      updatedLivePeople.add(targetLivePid);
      restoredPeople++;
    }
    if (bpMeta.name) touchedMediaIds.add(liveMediaId);
  }

  // A clipped face points at its newly matched live face. A fully cropped
  // face needs a private key until revert allocates a fresh media_faces ID.
  if (faceOrigins.length) {
    const remember = db.prepare(`INSERT INTO edit_face_origins
      (media_id,face_id,box_x,box_y,box_w,box_h,person_id,confidence,embedding,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`);
    let archivedKey = -1;
    for (const origin of faceOrigins) {
      const mediaId = oldToLiveMediaId.get(toNumber(origin.media_id));
      const [x, y, w, h] = [origin.box_x, origin.box_y, origin.box_w, origin.box_h].map(Number);
      if (!mediaId || ![x, y, w, h].every(Number.isFinite) || x < 0 || y < 0 || x > 1 || y > 1 ||
          w <= 0 || h <= 0 || w > 1 || h > 1) continue;
      if (origin.embedding == null) {
        const active = reboundFaces.get(toNumber(origin.face_id));
        if (active?.media === mediaId) remember.run(mediaId, active.id, x, y, w, h, null, null, null, null);
        continue;
      }
      if (!isFiniteEmbedding(origin.embedding)) continue;
      let pid: number | null = null;
      if (origin.person_id != null) {
        const oldPid = toNumber(origin.person_id);
        const meta = backupPersonById.get(oldPid);
        if (!meta || (!splitPeople && plan.conflictingPeople.has(oldPid))) continue;
        pid = getOrCreatePerson(oldPid, meta, null);
        if (!updatedLivePeople.has(pid)) {
          updPerson.run(meta.name, meta.isHidden, nowIso, pid);
          updatedLivePeople.add(pid);
          restoredPeople++;
        }
      }
      const confidence = Number(origin.confidence);
      remember.run(mediaId, archivedKey--, x, y, w, h, pid, Number.isFinite(confidence) ? confidence : 0,
        origin.embedding, nowIso);
    }
  }

  // A name change affects search results for all existing photos of the
  // person, including photos added after the backup was made.
  if (updatedLivePeople.size) {
    const rows = db.prepare('SELECT DISTINCT media_id FROM media_faces WHERE person_id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify([...updatedLivePeople]));
    for (const row of rows) touchedMediaIds.add(toNumber(row.media_id));
  }

  const markFacesDone = db.prepare(`
    INSERT INTO media_ai_state (media_id, face_done, updated_at) VALUES (?, 1, ?)
    ON CONFLICT(media_id) DO UPDATE SET face_done=1, updated_at=excluded.updated_at
  `);
  for (const mediaId of restoredFaceMedia) {
    if (!incompleteFaceMedia.has(mediaId)) markFacesDone.run(mediaId, nowIso);
  }
  return { oldPersonToLivePerson, restoredPeople, restoredFaces };
}
