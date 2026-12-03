# TDMS capture test design (T-110)

> Standards baseline: `repo-standards-review` v0.15.0. This is the test design
> (ISO/IEC/IEEE 29119-3) of test item T-110 in the [test plan](test-plan.md),
> which verifies LBA-REQ-110 (TDMS capture to a configurable drive).

The T-110 row of the test plan names the two scripts and links here. The procedure
moved here from that row (#13), word for word with one item per clause, because the
row had outgrown the 16 KiB a generated wiki page holds. A test-plan row is one test
page, so the row could not be split across pages, and the plan's `T-<three digits>`
IDs leave no room for a T-110a. T-110 passes when both scripts pass, so every item
below holds.

## 1. Writer, recovery, worker, sink and ring

Run `node test/capture-tdms.mjs`:

- `decodePngToXrgb` matches the source pixels for gray, gray with alpha, RGB and RGBA with each row filter (0 to 4) on the first row and the others in turn after it, for a view at a byte offset with `tEXt`, unknown and three `IDAT` chunks, and refuses 16 bad inputs (another format, a short signature, a first chunk that is not `IHDR` or an `IHDR` of the wrong length, data cut short, 16-bit samples, a palette, interlace, unknown compression and filter methods, an empty image, no `IEND`, too much, too little or non-zlib image data, and an unknown row filter);
- the lead-in and 142-byte metadata match their hex;
- the vendored wei05 golden (`test/fixtures/tdms/wei05-golden`: four input frames in three seconds and the split and `.tdms_index` that wei05 `build` wrote for them) matches its pinned SHA-256, and each input decodes to its formula pixels;
- the three selected frames give a split and `.tdms_index` byte-identical to those files and `index.json` frame entries equal to wei05's apart from the split path, and read back through a TDMS reader;
- the writer rolls over at the cap, refuses a frame below the free-space minimum before opening a split, truncates both files after a short, failing or zero-progress write, reports an open failure without skipping a split number, removes an empty split and refuses frames after finish;
- the free-space check counts the index entry and the frame's journal line (a later frame is refused without room for its own line), and for a new split the header in both files;
- after the worker waited for the PNG frames before a write chunk or an fsync, the free space is checked again against what the frame has left (a frame whose rest no longer fits is refused and rolled back, one that exactly fits is written, and no check runs when the pace did not wait);
- closing a split tries both files on its own, and a split whose close fails is still journaled and listed in `index.json`, refusing the frame that rolled over or setting `closeFailure` at finish, which the worker handler reports;
- both files are fsynced and each segment is read back in chunks (a mismatch or a short read is `TDMS_VERIFY`, and a failed fsync is cut back without a read);
- each truncation is tried on its own, and a split that cannot be cut back is left out of `index.json` with its frames, removed, and its number given to the next split;
- writes go in `ioChunkBytes` chunks with a pace before each chunk and before each of the two fsyncs and still give the golden bytes, and a writer holds no buffer between frames.
- Each frame read back adds a line to `index.journal.jsonl`, which finish removes;
- `recoverTdmsSeries` replays the journal when there is one, even beside a whole `index.json`, and otherwise returns a whole `index.json` as it is; the replay gives the manifest and files of the finished series after a torn tail and a stray split, leaves out a closed split of the wrong size or missing (and names the first split kept as `firstSplitPath`), a closed split whose `.tdms_index` is shorter, longer or missing against the length journaled for its last frame, a missing open split, an open split or index shorter than journaled and a reused split number whose pixels do not match, keeps only the new file's frame when a torn split's number was reused, stops its replay at a line that is not JSON, of no known kind or cut short and cuts the split back to match, replaces a partial `index.json`, fails without removing a split file, publishing `index.json` or dropping the journal when the journal cannot be read, `index.json` cannot be read with no journal there or is a folder, or an `lstat`, an `open` or a cut through the open handle fails with EIO, leaves out a closed split, an open split or an open split's `.tdms_index` that is a hard or symbolic link with its frames, removing only its name and leaving the file it names unchanged, leaves out with its frames an open split replaced by a copy of itself between its check and its opening, recovers the whole series from a journal that names its splits with Windows or with POSIX separators, checks for a stop before each `lstat`, `open` and read-back chunk and each of its cuts, removals and writes (an exact trace of every file operation) and keeps the journal when stopped before removing it, changes no file when stopped, recovers a moved series without touching the folder its journal names and names the moved files in `index.json`, leaves only `index.json` for a split with a header and no frame, and fails with `ENOENT` for a missing folder.
- The worker handler writes, stops on its first error, finishes once, lists its streams by number with the frames, bytes and first and last capture time `index.json` holds, and waits on the shared backlog flag (not at all without one; while it is set, woken when the sink clears it, and through many re-checks when it clears with no wake-up), saying whether it waited.
- `CaptureTdmsSink` with a fake backend keeps the first frame of each second, skips while two frames are in flight, stops once, finishes idempotently, survives a crash, a crash during finish, a worker that never finishes (Stop returns at the deadline without waiting for a close that hangs, and later replies change nothing), a reply whose close hangs (Stop goes on once the worker's 120 s are up), a crash whose close never ends or fails (the series are not recovered and the journal stays), an unwritable `tdms.json` and one whose write never ends (Stop goes on at the deadline with `TDMS_SUMMARY`, also with the wall clock set back an hour), ignores a crash after a clean finish, keeps the frames in flight within 256 MiB (a second 8K RGB frame waits, a small one still goes, an 8192x8192 RGBA frame stops TDMS with `TDMS_RAM`), skips frames and sets the shared flag while the ring backlog is at least 25% (clearing it wakes the worker and finish clears it), counts what the series hold when a split was torn, takes its capture times from the streams (null when none holds a frame), recovers a dead worker's series from its journal and counts a frame journaled but not acknowledged as written, names a dead worker's series whose recovery fails (a journal that is a folder) in `unpublished` with `recovery failed: EISDIR` and its journal kept but not a stream with no folder, counts after a timeout only the series with a published `index.json` and leaves the other's journal, naming it nowhere even when its `index.json` cannot be read, starts no other stream's recovery once the deadline has passed and names no series as failed for it, and sets and clears the flag through `updateBacklog`, which never sets it once finishing starts;
- the real worker writes two splits, a worker that dies reports its exit code, and the series of a real worker killed after two frames is recovered with both.
- The ring calls `onBacklogChange` as frames arrive and as each reaches the drive, and a throwing listener stops neither.
- The ring's `onFrameWritten` gets a wrapped frame's bytes whole and ignores a throwing consumer, and `backlogFraction` counts the bytes waiting for the drive but not the frame just written.

## 2. Extension activation

Run `node test/extension-activation.mjs`:

- admission names the 256 MiB TDMS reserve and drops it with `captureTdms` off;
- a piped capture writes `images-00001.tdms`, `index.json` and `tdms.json` with one frame per second per stream at the frame's time (LBA-REQ-117) and names each stream's split for Measurement Data Viewer in the Output channel;
- `captureTdms` off writes no TDMS;
- a palette PNG stops TDMS with a warning while both PNG frames are kept;
- a recorder that cannot start, by a throw or by an `error` event, still leaves `tdms.json`, replaces the capturing beacon with a failed one and lets the next capture start;
- a resource sampler whose spawn throws after the recorder started is reported as `Capture LabVIEW Launch (capture start)`, stops the recorder with its frame written to the ring (`ring.json`) and TDMS (`tdms.json`), publishes a failed beacon, leaves no capture for Stop and lets the next capture start;
- a resource sampler that emits `error` instead of starting fails the start the same way with a failed beacon and its frame in `tdms.json`;
- an `EPIPE` on ffmpeg's stdin at Stop and a LabVIEW launch that emits `error` are logged in the Output channel, no `error` reaches a child process or stream without a listener, and both captures complete;
- a Capture Desktop and a Capture LabVIEW Launch while a capture is starting are refused with a warning, and only the first makes a run folder and a recorder;
- while Stop is still finishing TDMS, a Capture is refused with its own warning and starts nothing, a second Stop says the capture is already stopping, the Output then names the first split the series lists, and the next capture starts once Stop has finished;
- a worker that cannot start warns and the PNG capture keeps both frames;
- with the ring behind, both frames are skipped, the ring tells TDMS its backlog more often than frames are offered, and the Output channel counts them;
- a stream whose `index.json` is a folder at Stop is named in the Output channel and in `tdms.json` `unpublished` with its journal kept;
- a GPU series whose `gpu.json` cannot be written at Stop warns, the capture is still stopped and assembled with the series marked unreadable, and a second Stop finds no capture running.

## 3. Journal, finish and summary failures

`node test/capture-tdms.mjs` also checks that

- a frame whose journal line no longer fits the free-space minimum just before it is written is cut back with the series unchanged;
- the read-back and the frame's journal line wait for the PNG frames and the split line does not;
- a split header that cannot be written removes both files even when a close fails and names that failure;
- an `index.json` that cannot be written keeps the journal and fails finish;
- recovery stops before checking the series folder or the tdms folder, listing the series folder or reading the journal;
- replay stops at a frame line without its pixel SHA-256, with a byte length that is not a count or without its index length, naming a file that is not a split or naming a split's index, at `null`, and at a split line without its SHA-256;
- the worker lists each stream it could not publish, also after TDMS stopped, and the sink keeps that list in `tdms.json`;
- and reading published `index.json` files after the deadline starts no other stream;
- `finish` and recovery replace an `index.json` that is a hard or symbolic link with a regular file without changing the file it names and leave no temporary file, a finish whose `index.json` is a folder fails (`EISDIR`, or `EPERM` on Windows) with no temporary file left, recovery removes a temporary `index.json` file an earlier write left, the exact trace opens the temporary file and renames it into place each after a stop check, a stop before the rename removes the temporary file and keeps the journal, a stop raised while an open split is opened closes it without checking it and changes no file, and the sink keeps why `tdms.json` could not be written (`summaryError`) also when TDMS had already stopped.

## 4. Activation failures

`node test/extension-activation.mjs` also checks that

- a `gpu.json` that cannot be written when the GPU sampler starts is logged in the Output channel and the capture stops with its frame;
- that a `tdms.json` that cannot be written after TDMS stopped on a palette PNG is named in the Output beside why TDMS stopped;
- and that a Stop while the capture is starting says it is recorded, stops the capture once it has started with its frame and no Stop offer, and leaves no capture for a second Stop.

## 5. Links, folders, deadlines and streams

`node test/capture-tdms.mjs` also checks that

- the writer refuses (`EEXIST`) a file, a hard link or a symbolic link already at a split's, its index's or the journal's name without changing the file it names;
- that recovery does not take an `index.json` that is a hard or symbolic link or that is replaced between its check and its opening, and rebuilds the series from its journal;
- that `index.json` that cannot be read (EIO) fails recovery with every file kept;
- that the exact trace checks for a stop before the check, open, handle check and read of a published `index.json` with no journal, and before the temporary `index.json`'s open, write, fsync and rename, renames it into place before removing the split files not kept and then the journal, and a stop at each of those points changes no file after it (a stop after the rename returns the published series with the journal kept);
- that a published series whose clean-up fails is still returned;
- that a `tdms.json` that is a hard or symbolic link is replaced with a regular file without changing the file it names, and one that is a folder fails (`EISDIR`, or `EPERM` on Windows) with no temporary file left;
- that a frame whose copy or post to the worker fails stops TDMS once with `TDMS_OFFER`, counts it not written and frees its place and its share of the reserve;
- that a wrap copy that finds no RAM fails the ring's finish once, naming the frames not written;
- that a writer that meets a file at a split's, index's or journal's name before journaling a frame fails its finish without writing `index.json` and leaves the folder as it was, while one that meets it after journaling publishes the frames it committed;
- that recovery fails (`TDMS_VERIFY`) on a journal that is a hard or symbolic link and changes no file;
- that recovery keeps a split file its journal does not name and another process's temporary `index.json`;
- that an `index.json` with a frame or split entry that is not whole is not taken;
- that a frame too big for an empty split, with or without the stream header, is refused with no split left and one that fits exactly is taken;
- that a finish that cannot be posted to the worker stops TDMS with `TDMS_FINISH`, counts the frames not written, closes the worker, recovers the journaled series once it exited and writes `tdms.json`;
- that a read of `index.json` stopped at the deadline opens no `index.json`;
- that a writer that committed no frame (its first frame over the split cap, below the free-space minimum or with a journal line that fails, or none given) writes no `index.json`, removing a journal it created, and an unfinished series there is still recovered;
- that the writer, the worker and recovery refuse a series folder that is a junction or a file (`TDMS_VERIFY`) with the files behind it unchanged and one stop check before the folder check;
- that Stop lists a `tdms` folder that is a junction in `unpublished` when recovering and leaves a stream folder that is a junction out;
- that a journal of more than 64 KiB is read in chunks with a stop check before each, a stop after the first chunk changing no file;
- that the worker lists a split that fails to close at finish in `closeFailures`, also when a bad PNG already stopped TDMS, and the sink and `tdms.json` keep that list;
- that a 33rd stream stops TDMS with `TDMS_STREAMS` before its folder is created and finish publishes the 32 streams;
- that `tdmsFailureLines` names each unpublished folder, each close failure other than the reason TDMS stopped, and a summary error only when it is not that reason;
- that an `index.json` with a frame in a split it does not list, ending past that split's size or without its pixel SHA-256, or a split outside its folder, is not taken (with no journal, recovery fails and keeps it), while a frame ending at its split's size is;
- that recovery leaves out a closed split shorter than a frame in it;
- that a torn or header-only split whose close fails at finish sets `closeFailure` saying it is left out, and a torn split whose close fails refuses the next frame;
- that recovery checks for a stop between batches of 1,024 journal records (`TDMS_REPLAY_BATCH`), after a due deadline timer has run, replaying lines as chunks are read;
- that a `tdms` or series folder replaced since it was made gets no file, `index.json` or removal through it (`TDMS_VERIFY`);
- that replay stops at a record of both kinds or a line over 1 MiB, and a split path through `..` is not taken;
- and that a close failure that stops TDMS names its folder.

## 6. Sixteenth review round

`node test/capture-tdms.mjs` also checks that

- a writer refuses a folder that already holds a file at `index.json` (`TDMS_VERIFY`, naming the folder) before it writes a frame, and the series there is still read as it was; a folder at `index.json` holds no series, so a writer made beside it, like one that finds it there at finish, journals its frames and fails finish (`EISDIR` or `EPERM`) with the journal kept, from which recovery publishes the series once the folder is gone;
- a writer given the tdms folder it was made in checks that folder before the series folder: one moved away and replaced by a junction to it, before the first file or before `index.json`, gets no file and no `index.json` through it (`TDMS_VERIFY`, naming the tdms folder);
- recovery refuses a series folder in a tdms folder that is a junction (`TDMS_VERIFY`) after a stop check before each folder's check, changing no file behind it, and Stop's own folder check (`checkOwnFolder`, before it reads a published `index.json`) checks the time before it looks at the folder;
- recovery replays a journal beside a whole older `index.json` and publishes every frame journaled, and a folder at `index.json` fails it (`EISDIR`) before any file changes, with a journal too;
- the exact trace checks the series folder and the tdms folder again, each after a stop check, before each cut, the temporary `index.json`'s creation, its rename and each removal, and reads no `index.json` when there is a journal;
- a series folder or a tdms folder moved away and replaced by a junction to it before `index.json` is renamed into place fails recovery (`TDMS_VERIFY`, naming that folder) and leaves the temporary `index.json` and the journal in the moved folder, and a series folder replaced so once `index.json` is in place keeps its journal; a series folder replaced by a new, empty folder (which `lstat` finds to be a folder, so only its identity tells it apart) fails recovery the same way, and nothing is written into the new folder;
- a close failure at a rollover, and one after a torn split, names its folder;
- a worker whose series folder is found replaced at finish lists it in `unpublished` and keeps the check's `TDMS_VERIFY` code in its reply, which the sink and `tdms.json` keep, while a finish that failed with any other code is `TDMS_FINISH`.

## 7. Seventeenth review round

`node test/capture-tdms.mjs` also checks that

- a stream whose only frame could not be posted to the worker is not salvaged at Stop (`TDMS_OFFER`), so an earlier capture's journal in a folder of its name is left as it is, with no `index.json` written;
- replay stops at a frame line whose split length is one byte past or short of the end of its pixels, keeping the frames before it, and at one whose byte length is negative even with its split length to match;
- a split file replaced after the writer created it (another file now at its name) is not removed when the split's cleanup runs: the file at the name is kept, the writer's own index is removed, and the error says the split is no longer the file TDMS created;
- a writer whose series folder is replaced once `index.json` is in place fails finish (`TDMS_VERIFY`, naming the folder), with `index.json` in the folder moved and the journal at the name left as it is;
- a folder made at `index.json` after recovery listed the series folder fails recovery (`EISDIR`) with the split files and the journal unchanged;
- an open split whose index ends inside its last entry, runs past it over bytes of no entry, holds an entry whose metadata is not its segment's, or one without its `TDSh` lead-in, is left out with its frames, and one whose index is shorter than journaled is left out before its split is read back;
- the exact trace checks both folders again once the temporary `index.json` is open, and reads an open split and its index for the index check after a stop check before each block; a series folder replaced by a junction or another folder while the temporary `index.json` is opened gets nothing written to it, and the journal stays;
- a worker whose last split fails to close at finish, in a series folder then found replaced, reports the close failure with its folder as the reason TDMS stopped and still lists the series unpublished.

## 8. Eighteenth review round

`node test/capture-tdms.mjs` also checks that

- a writer refused by an earlier series' split or journal writes no `index.owner.json` and leaves that series' files as they were, and one whose owner file cannot be written (EIO) removes it and its journal and commits no frame;
- the worker handler's series names its capture in `index.owner.json` (`tdmsSeriesOwnedBy` is true for that capture, false for another), also after finish, and each sink series carries the capture's random token;
- recovery rechecks the owner token and file identity against the directory snapshot before each change; replacing a stream folder after the sink's initial owner check leaves both folders unchanged and publishes neither, and replacing the owner file after publication keeps the journal;
- a stream folder holding an earlier capture's series is neither recovered nor read at Stop when the worker dies or never closes, so no stream is counted, none is listed unpublished and every file is left as it was, and a file at a stream folder's name whose post fails is never salvaged;
- a closed split, a closed split's index or the open split moved away or replaced before finish fails finish (`TDMS_VERIFY`, naming the file) with no `index.json` or temporary file and the journal kept, from which recovery publishes the frames still in the splits;
- recovery of an open split whose split and index reads return at most 7 bytes at a time gives the same series as a normal recovery;
- with no journal, an invalid `index.json` made after the folder was listed fails recovery (`TDMS_VERIFY`) and is left as it was, and a folder with neither file recovers an empty series with nothing written;
- a journal replaced once `index.json` is in place fails recovery (`TDMS_VERIFY`, saying it is no longer the journal replayed) and the new journal is kept; the exact trace checks the journal with `lstat` and stops before removing it.

`node test/extension-activation.mjs` also checks that a Stop whose TDMS finish is held makes its gate before Stop starts and waits only for the hook to be entered, so a finish slower than the test's wait fails the test instead of leaving a gate nobody releases; cleanup bounds its Stop wait and restores the patched method even when that wait expires.
