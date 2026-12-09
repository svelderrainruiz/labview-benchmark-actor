/**
 * LBA-REQ-141 (ADR-0103): the Windows trace collection helper. Windows PowerShell 5.1 compiles this C# 5 source with
 * Add-Type; one helper process holds every handle of a collection transaction and follows `src/traceCollect.ts` over
 * JSON lines. It has no naming policy: the planner in `src/traceInbox.ts` chooses the members and every name it
 * creates arrives in the protocol. It deletes only what it created itself. Messages never contain paths or account names.
 */
export const TRACE_COLLECT_HELPER_TYPE = 'LbaTraceCollect.Helper';

export const TRACE_COLLECT_HELPER_SOURCE = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace LbaTraceCollect
{
    public sealed class HelperFailure : Exception
    {
        public readonly string Code;
        public HelperFailure(string code, string message) : base(message) { Code = code; }
    }

    internal sealed class Entry
    {
        public string Name;
        public uint Attributes;
        public bool Directory { get { return (Attributes & 0x10) != 0; } }
        public bool Reparse { get { return (Attributes & 0x400) != 0; } }
    }

    internal sealed class Digest
    {
        public string Name;
        public long Bytes;
        public string Sha256;
    }

    public static class Helper
    {
        const uint SYNCHRONIZE = 0x00100000, DELETE = 0x00010000, READ_CONTROL = 0x00020000;
        const uint FILE_READ_DATA = 0x1, FILE_WRITE_DATA = 0x2, FILE_ADD_SUBDIRECTORY = 0x4, FILE_TRAVERSE = 0x20;
        const uint FILE_READ_ATTRIBUTES = 0x80, FILE_WRITE_ATTRIBUTES = 0x100;
        const uint FILE_SHARE_READ = 1, FILE_SHARE_WRITE = 2, FILE_SHARE_DELETE = 4;
        const uint FILE_OPEN = 1, FILE_CREATE = 2;
        const uint FILE_DIRECTORY_FILE = 0x1, FILE_SEQUENTIAL_ONLY = 0x4, FILE_SYNCHRONOUS_IO_NONALERT = 0x20;
        const uint FILE_NON_DIRECTORY_FILE = 0x40, FILE_OPEN_REPARSE_POINT = 0x200000;
        const uint OBJ_CASE_INSENSITIVE = 0x40;
        const uint DIRECTORY_READ = FILE_READ_DATA | FILE_TRAVERSE | FILE_READ_ATTRIBUTES | SYNCHRONIZE;
        const uint DIRECTORY_WRITE = DIRECTORY_READ | FILE_WRITE_DATA | FILE_ADD_SUBDIRECTORY;
        const uint FILE_READ = FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE;
        const uint FILE_WRITE = FILE_WRITE_DATA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES | READ_CONTROL | SYNCHRONIZE;
        const int STATUS_OBJECT_NAME_NOT_FOUND = unchecked((int)0xC0000034);
        const int STATUS_OBJECT_NAME_COLLISION = unchecked((int)0xC0000035);
        const int STATUS_OBJECT_PATH_NOT_FOUND = unchecked((int)0xC000003A);
        const int STATUS_SHARING_VIOLATION = unchecked((int)0xC0000043);
        const int STATUS_DELETE_PENDING = unchecked((int)0xC0000056);
        const int STATUS_FILE_IS_A_DIRECTORY = unchecked((int)0xC00000BA);
        const int STATUS_NOT_A_DIRECTORY = unchecked((int)0xC0000103);
        const int STATUS_STOPPED_ON_SYMLINK = unchecked((int)0x8000002D);
        const int ERROR_NO_MORE_FILES = 18;
        const int FileBasicInfo = 0, FileIdInfo = 18, FileAttributeTagInfo = 9, FileStandardInfo = 1, FileDispositionInfo = 4, FileRenameInformation = 10;
        const int FileFullDirectoryInfo = 14, FileFullDirectoryRestartInfo = 15;
        const long ReceiptLimit = 1048576;

        [StructLayout(LayoutKind.Sequential)]
        struct UNICODE_STRING { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

        [StructLayout(LayoutKind.Sequential)]
        struct OBJECT_ATTRIBUTES
        {
            public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Attributes;
            public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct IO_STATUS_BLOCK { public IntPtr Status; public IntPtr Information; }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_ATTRIBUTE_TAG_INFO { public uint FileAttributes; public uint ReparseTag; }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_STANDARD_INFO
        {
            public long AllocationSize; public long EndOfFile; public uint NumberOfLinks;
            public byte DeletePending; public byte Directory;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_BASIC_INFO
        {
            public long CreationTime; public long LastAccessTime; public long LastWriteTime; public long ChangeTime;
            public uint FileAttributes;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct FILE_ID_INFO { public ulong VolumeSerialNumber; public ulong FileIdLow; public ulong FileIdHigh; }

        [DllImport("ntdll.dll")]
        static extern int NtCreateFile(out IntPtr handle, uint access, ref OBJECT_ATTRIBUTES attributes,
            out IO_STATUS_BLOCK status, IntPtr allocationSize, uint fileAttributes, uint share, uint disposition,
            uint options, IntPtr eaBuffer, uint eaLength);
        [DllImport("ntdll.dll")]
        static extern int NtSetInformationFile(SafeFileHandle file, out IO_STATUS_BLOCK status, IntPtr info, uint length, int infoClass);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FILE_ATTRIBUTE_TAG_INFO info, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FILE_STANDARD_INFO info, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FILE_BASIC_INFO info, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FILE_ID_INFO info, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, IntPtr buffer, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFileInformationByHandle(SafeFileHandle file, int infoClass, IntPtr buffer, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool ReadFile(SafeFileHandle file, byte[] buffer, uint size, out uint read, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool WriteFile(SafeFileHandle file, byte[] buffer, uint size, out uint written, IntPtr overlapped);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool SetFilePointerEx(SafeFileHandle file, long distance, IntPtr newPosition, uint method);
        [DllImport("kernel32.dll", SetLastError = true)]
        static extern bool FlushFileBuffers(SafeFileHandle file);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern uint GetDriveTypeW(string root);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern uint QueryDosDeviceW(string deviceName, StringBuilder targetPath, int max);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, StringBuilder volumeName, uint volumeSize,
            IntPtr serial, IntPtr maxComponent, IntPtr flags, StringBuilder fileSystem, uint fileSystemSize);

        static StreamReader input;
        static StreamWriter output;
        static readonly JavaScriptSerializer json = new JavaScriptSerializer();
        static readonly List<SafeFileHandle> held = new List<SafeFileHandle>();
        static SafeFileHandle inbox, run, staging;
        static string stagingName;
        static bool published;
        // Set when the folder holds anything else or its ownership could not be established: it is then kept as it is.
        static bool stagingKept;
        static bool ownershipUnknown;
        static string destinationName;
        static string approvedInbox;
        static string approvedDestination;
        static List<string> candidateSuffixes;
        static List<Entry> publishedEntries;
        static readonly List<SafeFileHandle> sources = new List<SafeFileHandle>();
        static readonly List<string> snapshots = new List<string>();
        static readonly List<SafeFileHandle> verifiedMembers = new List<SafeFileHandle>();
        static readonly Dictionary<string, string> stagedIdentities = new Dictionary<string, string>(StringComparer.Ordinal);
        // This attempt's admission to its run folder (see Admit); held until the terminal reply has been written.
        static System.Threading.Mutex admission;

        public static int Run()
        {
            json.MaxJsonLength = int.MaxValue;
            input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
            output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
            output.AutoFlush = true;
            output.NewLine = "\n";
            try
            {
                Emit("hello", null);
                Execute();
            }
            catch (HelperFailure failure)
            {
                DiscardOwnStaging();
                if (failure.Code != "closed") EmitError(failure.Code, failure.Message);
            }
            catch (Exception)
            {
                DiscardOwnStaging();
                EmitError("io-error", "The trace collection helper failed unexpectedly.");
            }
            finally
            {
                ReleaseVerified();
                if (staging != null) staging.Dispose();
                for (int index = held.Count - 1; index >= 0; index -= 1) held[index].Dispose();
                // Last, after the terminal reply and every handle: the next attempt on this run finds nothing still held.
                if (admission != null)
                {
                    try { admission.ReleaseMutex(); } catch (Exception) { }
                    admission.Dispose();
                    admission = null;
                }
            }
            return 0;
        }

        // One collection attempt per run folder in this Windows session, the same session ID (console or RDP session):
        // Local\ is the per-session namespace, not per logon, so other credentials in this session reach the same mutex,
        // subject to its security descriptor. The key is the held run folder's identity (volume serial and file id), never
        // its path, so a different case, an 8.3 short name or any other spelling of the same folder is the same key. There
        // is no wait: a second attempt is refused as busy before it lists or creates anything. A previous holder that died
        // without releasing it (abandoned) cannot still be collecting, so this attempt is admitted.
        static void Admit()
        {
            string key = "Local\\LbaTraceCollect.Run." + Identity(run).Replace(':', '.');
            System.Threading.Mutex mutex;
            try
            {
                mutex = new System.Threading.Mutex(false, key);
            }
            catch (Exception)
            {
                throw new HelperFailure("io-error", "The run folder's collection lock could not be opened.");
            }
            bool acquired;
            try
            {
                acquired = mutex.WaitOne(0);
            }
            catch (System.Threading.AbandonedMutexException)
            {
                acquired = true;
            }
            catch (Exception)
            {
                mutex.Dispose();
                throw new HelperFailure("io-error", "The run folder's collection lock could not be acquired.");
            }
            if (!acquired)
            {
                mutex.Dispose();
                throw new HelperFailure("busy", "Another trace collection of this run folder is in progress.");
            }
            admission = mutex;
        }

        static void Execute()
        {
            Dictionary<string, object> open = Expect("open");
            string receiptName = SafeName(Text(open, "receipt"));
            stagingName = SafeName(Text(open, "staging"));
            string receiptTemp = SafeName(Text(open, "receiptTemp"));
            candidateSuffixes = Names(open, "candidates");
            if (candidateSuffixes.Count == 0) throw new HelperFailure("io-error", "The collector sent an incomplete message.");
            foreach (string suffix in candidateSuffixes)
                if (suffix.Length < 2 || suffix[0] != '.') throw new HelperFailure("io-error", "The collector sent an invalid name.");
            List<string> inboxChain = new List<string>();
            List<string> runChain = new List<string>();
            inbox = OpenChain(Text(open, "inbox"), DIRECTORY_READ, "missing", inboxChain);
            run = OpenChain(Text(open, "run"), DIRECTORY_WRITE, "io-error", runChain);
            // The TypeScript path check cannot see aliases such as 8.3 short names; held identities can.
            if (runChain.Contains(inboxChain[inboxChain.Count - 1]) || inboxChain.Contains(runChain[runChain.Count - 1]))
                throw new HelperFailure("unsafe-path", "The run folder and the trace inbox must be separate folders.");
            // Before any listing: the leftover limit Node applies to the run listing is then a bound for the whole run.
            Admit();
            destinationName = SafeName(Text(open, "destination"));

            Dictionary<string, object> opened = new Dictionary<string, object>();
            opened["inbox"] = Listing(Enumerate(inbox));
            opened["run"] = Listing(Enumerate(run));
            opened["destination"] = DescribeDestination(destinationName);
            opened["receipt"] = ReadReceipt(receiptName);
            Emit("opened", opened);

            Dictionary<string, object> plan = Expect("plan", "abort");
            if (Text(plan, "op") == "abort") { Emit("aborted", null); return; }
            List<string> members = new List<string>();
            foreach (string name in Names(plan, "members")) members.Add(SafeName(name));
            foreach (string name in members)
            {
                // Each snapshot is taken as soon as its source is open: an attribute-only write to an earlier source
                // while a later part is being opened must show as a change, not be absorbed into its baseline.
                SafeFileHandle source = OpenSource(name);
                sources.Add(source);
                snapshots.Add(Snapshot(source));
            }

            if (Text(plan, "mode") == "compare")
            {
                List<Digest> hashed = new List<Digest>();
                for (int index = 0; index < members.Count; index += 1)
                {
                    hashed.Add(Copy(members[index], sources[index], null));
                    RequireUnchanged(sources[index], snapshots[index]);
                }
                // The inbox and destination after hashing: Node re-plans and re-verifies them before either success.
                Dictionary<string, object> hashedBody = With("members", Members(hashed));
                // Destination first: a part that appears while the destination is rehashed is still in the inbox listing.
                hashedBody["destination"] = DescribeDestination(destinationName);
                // Every source again after the destination: one touched while a later source or the destination was
                // hashed must not pass as an unchanged collection on the matching-receipt path.
                for (int index = 0; index < members.Count; index += 1) RequireUnchanged(sources[index], snapshots[index]);
                List<Entry> listed = Enumerate(inbox);
                hashedBody["inbox"] = Listing(listed);
                approvedInbox = CandidateKey(listed);
                approvedDestination = json.Serialize(hashedBody["destination"]);
                Emit("hashed", hashedBody);
                Dictionary<string, object> next = Expect("receipt", "confirm", "abort");
                if (Text(next, "op") == "abort") { Emit("aborted", null); return; }
                if (Text(next, "op") == "confirm")
                {
                    // Node reports already-collected on this acknowledgement, so the destination, the sources and the
                    // inbox must still be as approved at hashed: a split that appeared since then is refused here.
                    RequireStable();
                    Emit("confirmed", null);
                    return;
                }
                WriteReceipt(receiptTemp, receiptName, Text(next, "receipt"));
                Emit("done", null);
                return;
            }
            if (Text(plan, "mode") != "stage") throw new HelperFailure("io-error", "The collection plan has no valid mode.");

            staging = Create(run, stagingName, DIRECTORY_READ | FILE_WRITE_DATA | DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                FILE_DIRECTORY_FILE);
            List<Digest> copied = new List<Digest>();
            for (int index = 0; index < members.Count; index += 1)
            {
                using (SafeFileHandle target = Create(staging, members[index], FILE_WRITE, 0, FILE_NON_DIRECTORY_FILE | FILE_SEQUENTIAL_ONLY))
                {
                    // Recorded at creation: cleanup deletes a staged name only while it is still this very file.
                    stagedIdentities[members[index]] = Identity(target);
                    Digest digest = Copy(members[index], sources[index], target);
                    RequireUnchanged(sources[index], snapshots[index]);
                    if (!FlushFileBuffers(target)) throw new HelperFailure("io-error", "A staged trace could not be flushed.");
                    copied.Add(digest);
                }
            }
            List<Digest> restaged;
            Verify(staging, copied, false, out restaged);
            Emit("ready", With("members", Members(copied)));

            Dictionary<string, object> commit = Expect("commit", "abort");
            if (Text(commit, "op") == "abort") { DiscardOwnStaging(); Emit("aborted", null); return; }
            for (int index = 0; index < members.Count; index += 1) RequireUnchanged(sources[index], snapshots[index]);
            Dictionary<string, object> recheck = new Dictionary<string, object>();
            List<Entry> rechecked = Enumerate(inbox);
            recheck["inbox"] = Listing(rechecked);
            approvedInbox = CandidateKey(rechecked);
            Emit("recheck", recheck);

            Dictionary<string, object> publish = Expect("publish", "abort");
            if (Text(publish, "op") == "abort") { DiscardOwnStaging(); Emit("aborted", null); return; }
            string receipt = Text(publish, "receipt");
            // Held handles cannot stop a new split part appearing, so the inbox Node approved is checked again just
            // before publication and again just before the receipt (the success marker) is committed.
            RequireStable();
            int status = Rename(staging, run, destinationName);
            if (status == STATUS_OBJECT_NAME_COLLISION)
                throw new HelperFailure("conflict", "The run's trace folder appeared during collection; it was left untouched.");
            if (status < 0) throw new HelperFailure("io-error", "The staged traces could not be published (status 0x" + status.ToString("X8") + ").");
            published = true;
            try
            {
                List<Digest> verified;
                publishedEntries = Verify(staging, copied, true, out verified);
                // Every published member is now held read-shared only, so no writer, rename or delete can change the
                // verified bytes until the receipt that records them is committed.
                Emit("verified", With("members", Members(verified)));
                Dictionary<string, object> seal = Expect("seal", "abort");
                if (Text(seal, "op") == "abort")
                {
                    // The collector did not accept the verified copy: it is withdrawn like a changed inbox, so no folder
                    // stays published without its receipt, unless it no longer holds only what was staged (conflict).
                    ReleaseVerified();
                    Withdraw();
                    Emit("aborted", null);
                    return;
                }
                WriteReceipt(receiptTemp, receiptName, receipt);
            }
            catch (HelperFailure failure)
            {
                // The withdrawal renames the folder, which Windows refuses while a file in it is open.
                ReleaseVerified();
                if (failure.Code == "changed" || failure.Code == "busy" || failure.Code == "closed") Withdraw();
                throw;
            }
            finally
            {
                ReleaseVerified();
            }
            Emit("published", null);
        }

        static void ReleaseVerified()
        {
            for (int index = verifiedMembers.Count - 1; index >= 0; index -= 1) verifiedMembers[index].Dispose();
            verifiedMembers.Clear();
        }

        static void RequireStable()
        {
            // The destination is rehashed first, so an attribute-only source write during that pass, which the
            // inbox's names-and-flags listing cannot show, is still caught by the source checks after it.
            if (approvedDestination != null && json.Serialize(DescribeDestination(destinationName)) != approvedDestination)
                throw new HelperFailure("conflict", "The run's trace folder changed during collection.");
            // A first collection has no approved destination: the folder it just published must still hold exactly the
            // members its verification listed after hashing. Another file is someone else's and is left in place.
            if (publishedEntries != null && !SameEntries(publishedEntries, Enumerate(staging)))
                throw new HelperFailure("conflict", "The published trace folder changed before its receipt was written; it was left in place.");
            for (int index = 0; index < sources.Count; index += 1) RequireUnchanged(sources[index], snapshots[index]);
            if (CandidateKey(Enumerate(inbox)) != approvedInbox)
                throw new HelperFailure("changed", "The trace inbox changed during collection.");
        }

        // The inbox entries Node's planner classifies (the suffixes arrive in open), sorted by name: an unrelated file such
        // as desktop.ini, or another enumeration order, is not a change, while a new part, a competing export or a
        // second DETT is. OrdinalIgnoreCase matches at least every name the planner's lower-casing does. Like the planner,
        // a name that is not an exact Windows basename is checked before any suffix: the approved listing held none, so a
        // late one (such as Capture.000001.xml. with its trailing dot) is a change whatever it ends with.
        static string CandidateKey(List<Entry> entries)
        {
            List<Entry> chosen = new List<Entry>();
            foreach (Entry entry in entries)
            {
                if (!PlannerBasename(entry.Name)) { chosen.Add(entry); continue; }
                foreach (string suffix in candidateSuffixes)
                {
                    if (entry.Name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase)) { chosen.Add(entry); break; }
                }
            }
            chosen.Sort((left, right) => string.CompareOrdinal(left.Name, right.Name));
            return json.Serialize(Listing(chosen));
        }

        // The planner's exact-basename rule (planTraceInbox refuses any other name as invalid-name).
        static bool PlannerBasename(string name)
        {
            if (string.IsNullOrEmpty(name) || name.EndsWith(".", StringComparison.Ordinal) || name.EndsWith(" ", StringComparison.Ordinal)) return false;
            foreach (char character in name)
            {
                if (character < ' ' || "\\/:<>?\"*|".IndexOf(character) >= 0) return false;
            }
            return true;
        }

        // A refusal after publication but before the receipt withdraws the published folder only while it provably holds
        // nothing but what this helper staged (OwnsStaging): it is renamed back to its staging name (never replacing
        // anything) and only those files are deleted, so no incomplete set stays published. Anything else in it is
        // someone else's, and an inspection that fails establishes nothing: either way the folder is left, or put back,
        // in place as a conflict, without a receipt, and excluded from any further automatic cleanup (stagingKept).
        static void Withdraw()
        {
            if (!OwnsStaging()) throw LeftInPlace();
            int status = Rename(staging, run, stagingName);
            if (status < 0)
            {
                // Windows refuses the rename while a file in the folder is open, for example one that was just added.
                if (!OwnsStaging()) throw LeftInPlace();
                throw new HelperFailure("io-error", "The published traces could not be withdrawn; no receipt was written.");
            }
            published = false;
            // A file added between the check and the rename is not deleted: the folder goes back to where it was published.
            if (OwnsStaging() && RemoveOwnStaging())
            {
                staging.Dispose();
                staging = null;
                return;
            }
            if (Rename(staging, run, destinationName) >= 0)
            {
                published = true;
                throw LeftInPlace();
            }
            stagingKept = true;
            throw new HelperFailure("conflict", "A file was added to the trace folder while it was withdrawn; it was left in the run's staging folder.");
        }

        static HelperFailure LeftInPlace()
        {
            stagingKept = true;
            return new HelperFailure("conflict", ownershipUnknown
                ? "The published trace folder's ownership could not be established; it was left in place without a receipt."
                : "The published trace folder holds files this collector did not stage; it was left in place without a receipt.");
        }

        // True only while staging (or the published folder, through the same handle) holds exactly the files this helper
        // staged: the same names, case included, as plain files with the identities recorded when they were created. A
        // listing or identity read that fails proves nothing, so it is a mismatch too, never an io-error that would skip
        // restoring the published folder or let a later cleanup delete it.
        static bool OwnsStaging()
        {
            try
            {
                List<Entry> entries = Enumerate(staging);
                if (entries.Count != stagedIdentities.Count) return false;
                foreach (Entry entry in entries)
                {
                    string identity;
                    if (entry.Directory || entry.Reparse || !stagedIdentities.TryGetValue(entry.Name, out identity)) return false;
                    int status;
                    SafeFileHandle handle = NtOpen(staging, entry.Name, FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        FILE_OPEN, FILE_NON_DIRECTORY_FILE, out status);
                    if (handle == null) return false;
                    using (handle) if (Identity(handle) != identity) return false;
                }
                return true;
            }
            catch (Exception)
            {
                ownershipUnknown = true;
                stagingKept = true;
                return false;
            }
        }

        static Dictionary<string, object> Expect(params string[] ops)
        {
            string line = input.ReadLine();
            if (line == null) throw new HelperFailure("closed", "The collector closed the protocol.");
            Dictionary<string, object> message = json.DeserializeObject(line) as Dictionary<string, object>;
            if (message == null) throw new HelperFailure("io-error", "The collector sent an invalid message.");
            string op = Text(message, "op");
            if (Array.IndexOf(ops, op) < 0) throw new HelperFailure("io-error", "The collector sent an unexpected message.");
            return message;
        }

        static string Text(Dictionary<string, object> message, string key)
        {
            object value;
            if (!message.TryGetValue(key, out value) || !(value is string)) throw new HelperFailure("io-error", "The collector sent an incomplete message.");
            return (string)value;
        }

        static List<string> Names(Dictionary<string, object> message, string key)
        {
            object value;
            object[] items = message.TryGetValue(key, out value) ? value as object[] : null;
            if (items == null) throw new HelperFailure("io-error", "The collector sent an incomplete message.");
            List<string> names = new List<string>();
            foreach (object item in items)
            {
                if (!(item is string)) throw new HelperFailure("io-error", "The collector sent an invalid name.");
                names.Add((string)item);
            }
            return names;
        }

        static void Emit(string name, Dictionary<string, object> body)
        {
            Dictionary<string, object> message = new Dictionary<string, object>();
            message["event"] = name;
            if (body != null) foreach (KeyValuePair<string, object> pair in body) message[pair.Key] = pair.Value;
            output.WriteLine(json.Serialize(message));
        }

        static Dictionary<string, object> With(string key, object value)
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body[key] = value;
            return body;
        }

        static void EmitError(string code, string text)
        {
            Dictionary<string, object> body = new Dictionary<string, object>();
            body["code"] = code;
            body["message"] = text;
            try { Emit("error", body); } catch (Exception) { }
        }

        static string SafeName(string name)
        {
            if (name.Length == 0 || name.Length > 255 || name == "." || name == ".." || name.IndexOfAny(new char[] { '\\', '/', ':', '\0' }) >= 0)
                throw new HelperFailure("invalid-name", "A trace name is not a single Windows file name.");
            return name;
        }

        static SafeFileHandle Hold(SafeFileHandle handle)
        {
            held.Add(handle);
            return handle;
        }

        static SafeFileHandle NtOpen(SafeFileHandle root, string name, uint access, uint share, uint disposition, uint options, out int status)
        {
            IntPtr text = Marshal.StringToHGlobalUni(name);
            IntPtr unicode = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
            bool added = false;
            try
            {
                root.DangerousAddRef(ref added);
                UNICODE_STRING value = new UNICODE_STRING();
                value.Length = (ushort)(name.Length * 2);
                value.MaximumLength = (ushort)(name.Length * 2 + 2);
                value.Buffer = text;
                Marshal.StructureToPtr(value, unicode, false);
                OBJECT_ATTRIBUTES attributes = new OBJECT_ATTRIBUTES();
                attributes.Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES));
                attributes.RootDirectory = root.DangerousGetHandle();
                attributes.ObjectName = unicode;
                attributes.Attributes = OBJ_CASE_INSENSITIVE;
                IntPtr handle;
                IO_STATUS_BLOCK block;
                status = NtCreateFile(out handle, access | SYNCHRONIZE, ref attributes, out block, IntPtr.Zero, 0, share, disposition,
                    options | FILE_SYNCHRONOUS_IO_NONALERT | FILE_OPEN_REPARSE_POINT, IntPtr.Zero, 0);
                if (status < 0 || status == STATUS_STOPPED_ON_SYMLINK) return null;
                return new SafeFileHandle(handle, true);
            }
            finally
            {
                if (added) root.DangerousRelease();
                Marshal.FreeHGlobal(unicode);
                Marshal.FreeHGlobal(text);
            }
        }

        static SafeFileHandle Create(SafeFileHandle root, string name, uint access, uint share, uint options)
        {
            int status;
            SafeFileHandle handle = NtOpen(root, name, access, share, FILE_CREATE, options, out status);
            if (handle == null)
            {
                if (status == STATUS_OBJECT_NAME_COLLISION) throw new HelperFailure("conflict", "A collection file already exists; it was left untouched.");
                throw new HelperFailure("io-error", "A collection file could not be created.");
            }
            return handle;
        }

        static FILE_ATTRIBUTE_TAG_INFO Tag(SafeFileHandle handle)
        {
            FILE_ATTRIBUTE_TAG_INFO info;
            if (!GetFileInformationByHandleEx(handle, FileAttributeTagInfo, out info, (uint)Marshal.SizeOf(typeof(FILE_ATTRIBUTE_TAG_INFO))))
                throw new HelperFailure("io-error", "File attributes could not be read.");
            return info;
        }

        static void RequireDirectory(SafeFileHandle handle)
        {
            FILE_ATTRIBUTE_TAG_INFO info = Tag(handle);
            if ((info.FileAttributes & 0x400) != 0) throw new HelperFailure("unsafe-path", "A folder on the collection path is a junction, link or other reparse point.");
            if ((info.FileAttributes & 0x10) == 0) throw new HelperFailure("unsafe-path", "A folder on the collection path is not a folder.");
        }

        static void RequireRegularFile(SafeFileHandle handle)
        {
            FILE_ATTRIBUTE_TAG_INFO info = Tag(handle);
            if ((info.FileAttributes & 0x400) != 0) throw new HelperFailure("unsafe-path", "A trace is a link or other reparse point.");
            if ((info.FileAttributes & 0x10) != 0) throw new HelperFailure("unsafe-path", "A trace name is a folder.");
        }

        // Every component is opened by handle relative to its parent, refusing reparse points, and stays open without
        // FILE_SHARE_DELETE so nothing on the path can be renamed or replaced during the transaction.
        static SafeFileHandle OpenChain(string path, uint access, string missingCode, List<string> identities)
        {
            char drive = path.Length < 4 ? ' ' : char.ToUpperInvariant(path[0]);
            if (drive < 'A' || drive > 'Z' || path.Substring(1, 2) != ":\\")
                throw new HelperFailure("unsafe-path", "Collection paths must be absolute paths on a local drive.");
            string root = path.Substring(0, 3);
            uint driveType = GetDriveTypeW(root);
            if (driveType != 2 && driveType != 3) throw new HelperFailure("unsafe-path", "Collection paths must be on a local fixed or removable drive.");
            StringBuilder deviceTarget = new StringBuilder(32768);
            if (QueryDosDeviceW(root.Substring(0, 2), deviceTarget, deviceTarget.Capacity) == 0
                || deviceTarget.ToString().StartsWith("\\??\\", StringComparison.OrdinalIgnoreCase))
                throw new HelperFailure("unsafe-path", "Collection paths must not use a SUBST drive.");
            SafeFileHandle current = CreateFileW("\\\\?\\" + root, DIRECTORY_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, IntPtr.Zero, 3,
                0x02000000 | 0x00200000, IntPtr.Zero);
            if (current.IsInvalid) { current.Dispose(); throw new HelperFailure("io-error", "The drive could not be opened."); }
            Hold(current);
            // The root identity is part of the chain so aliases cannot hide a shared folder.
            identities.Add(Identity(current));
            StringBuilder fileSystem = new StringBuilder(64);
            if (!GetVolumeInformationByHandleW(current, null, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fileSystem, 64)
                || (fileSystem.ToString() != "NTFS" && fileSystem.ToString() != "ReFS"))
                throw new HelperFailure("unsafe-path", "Collection paths must be on an NTFS or ReFS volume.");
            string[] parts = path.Substring(3).Split('\\');
            for (int index = 0; index < parts.Length; index += 1)
            {
                string part = parts[index];
                if (part.Length == 0 || part == "." || part == ".." || part.IndexOfAny(new char[] { '/', ':', '\0' }) >= 0)
                    throw new HelperFailure("unsafe-path", "Collection paths must be normalized absolute paths.");
                uint want = index == parts.Length - 1 ? access : DIRECTORY_READ;
                int status;
                SafeFileHandle next = NtOpen(current, part, want, FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN, FILE_DIRECTORY_FILE, out status);
                if (next == null)
                {
                    if (status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_OBJECT_PATH_NOT_FOUND || status == STATUS_DELETE_PENDING)
                        throw new HelperFailure(missingCode, "A collection folder does not exist.");
                    if (status == STATUS_NOT_A_DIRECTORY || status == STATUS_STOPPED_ON_SYMLINK)
                        throw new HelperFailure("unsafe-path", "A folder on the collection path is not a plain folder.");
                    if (status == STATUS_SHARING_VIOLATION) throw new HelperFailure("io-error", "A folder on the collection path is being renamed or deleted.");
                    throw new HelperFailure("io-error", "A collection folder could not be opened.");
                }
                Hold(next);
                RequireDirectory(next);
                identities.Add(Identity(next));
                current = next;
            }
            return current;
        }

        // Volume serial plus the 128-bit file id: the same folder reached through another spelling (an 8.3 short
        // name, for example) has the same identity.
        static string Identity(SafeFileHandle handle)
        {
            FILE_ID_INFO info;
            if (!GetFileInformationByHandleEx(handle, FileIdInfo, out info, (uint)Marshal.SizeOf(typeof(FILE_ID_INFO))))
                throw new HelperFailure("io-error", "A collection folder identity could not be read.");
            return info.VolumeSerialNumber.ToString("x16") + ":" + info.FileIdHigh.ToString("x16") + info.FileIdLow.ToString("x16");
        }

        static List<Entry> Enumerate(SafeFileHandle directory)
        {
            List<Entry> entries = new List<Entry>();
            const int size = 65536;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int infoClass = FileFullDirectoryRestartInfo;
                while (true)
                {
                    if (!GetFileInformationByHandleEx(directory, infoClass, buffer, size))
                    {
                        if (Marshal.GetLastWin32Error() == ERROR_NO_MORE_FILES) break;
                        throw new HelperFailure("io-error", "A collection folder could not be listed.");
                    }
                    infoClass = FileFullDirectoryInfo;
                    int offset = 0;
                    while (true)
                    {
                        IntPtr record = IntPtr.Add(buffer, offset);
                        int next = Marshal.ReadInt32(record, 0);
                        Entry entry = new Entry();
                        entry.Attributes = (uint)Marshal.ReadInt32(record, 56);
                        entry.Name = Marshal.PtrToStringUni(IntPtr.Add(record, 68), Marshal.ReadInt32(record, 60) / 2);
                        if (entry.Name != "." && entry.Name != "..") entries.Add(entry);
                        if (next == 0) break;
                        offset += next;
                    }
                }
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
            return entries;
        }

        static object[] Listing(List<Entry> entries)
        {
            List<object> list = new List<object>();
            foreach (Entry entry in entries)
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["name"] = entry.Name;
                item["directory"] = entry.Directory;
                item["reparse"] = entry.Reparse;
                list.Add(item);
            }
            return list.ToArray();
        }

        static object[] Members(List<Digest> digests)
        {
            List<object> list = new List<object>();
            foreach (Digest digest in digests)
            {
                Dictionary<string, object> item = new Dictionary<string, object>();
                item["name"] = digest.Name;
                item["bytes"] = digest.Bytes;
                item["sha256"] = digest.Sha256;
                list.Add(item);
            }
            return list.ToArray();
        }

        // Read-only open that denies writers and deletion. A sharing violation means another process still has the
        // file open (a writer that has not finished), which is refused rather than copied.
        static SafeFileHandle OpenSource(string name)
        {
            int status;
            SafeFileHandle handle = NtOpen(inbox, name, FILE_READ, FILE_SHARE_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE | FILE_SEQUENTIAL_ONLY, out status);
            if (handle == null)
            {
                if (status == STATUS_SHARING_VIOLATION) throw new HelperFailure("busy", "A trace is still open in another program.");
                if (status == STATUS_OBJECT_NAME_NOT_FOUND || status == STATUS_DELETE_PENDING) throw new HelperFailure("changed", "A trace disappeared from the inbox during collection.");
                if (status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_STOPPED_ON_SYMLINK) throw new HelperFailure("unsafe-path", "A trace name is a folder, junction or link.");
                throw new HelperFailure("io-error", "A trace could not be opened.");
            }
            Hold(handle);
            RequireRegularFile(handle);
            return handle;
        }

        static long Length(SafeFileHandle handle)
        {
            FILE_STANDARD_INFO info;
            if (!GetFileInformationByHandleEx(handle, FileStandardInfo, out info, (uint)Marshal.SizeOf(typeof(FILE_STANDARD_INFO))))
                throw new HelperFailure("io-error", "A trace length could not be read.");
            return info.EndOfFile;
        }

        // Size, last-write and change time of a held source. Any difference between two snapshots means a writer
        // still touched the file, so the copy is refused as busy instead of risking a half-written part.
        static string Snapshot(SafeFileHandle handle)
        {
            FILE_BASIC_INFO info;
            if (!GetFileInformationByHandleEx(handle, FileBasicInfo, out info, (uint)Marshal.SizeOf(typeof(FILE_BASIC_INFO))))
                throw new HelperFailure("io-error", "A trace timestamp could not be read.");
            return Length(handle) + "/" + info.LastWriteTime + "/" + info.ChangeTime;
        }

        static void RequireUnchanged(SafeFileHandle handle, string before)
        {
            if (Snapshot(handle) != before) throw new HelperFailure("busy", "A trace was still being written during collection.");
        }

        static Digest Copy(string name, SafeFileHandle source, SafeFileHandle target)
        {
            if (!SetFilePointerEx(source, 0, IntPtr.Zero, 0)) throw new HelperFailure("io-error", "A trace could not be read.");
            long expected = Length(source);
            byte[] buffer = new byte[1048576];
            long total = 0;
            using (SHA256 sha = new SHA256CryptoServiceProvider())
            {
                while (true)
                {
                    uint read;
                    if (!ReadFile(source, buffer, (uint)buffer.Length, out read, IntPtr.Zero)) throw new HelperFailure("io-error", "A trace could not be read.");
                    if (read == 0) break;
                    sha.TransformBlock(buffer, 0, (int)read, null, 0);
                    if (target != null)
                    {
                        uint written;
                        if (!WriteFile(target, buffer, read, out written, IntPtr.Zero) || written != read)
                            throw new HelperFailure("io-error", "A trace could not be staged.");
                    }
                    total += read;
                }
                sha.TransformFinalBlock(buffer, 0, 0);
                if (total != expected || Length(source) != expected) throw new HelperFailure("busy", "A trace was still being written during collection.");
                Digest digest = new Digest();
                digest.Name = name;
                digest.Bytes = total;
                digest.Sha256 = BitConverter.ToString(sha.Hash).Replace("-", "").ToLowerInvariant();
                return digest;
            }
        }

        // Returns the membership listed after hashing. A published folder whose membership differs (another file added
        // while it was verified) is a conflict and left in place; a staging folder that changes is an io-error. Published
        // members stay open read-shared only (verifiedMembers) until the receipt is committed, so the digests returned
        // in hashedDigests are the bytes the receipt records.
        static List<Entry> Verify(SafeFileHandle directory, List<Digest> expected, bool publishedCopy, out List<Digest> hashedDigests)
        {
            string membershipCode = publishedCopy ? "conflict" : "io-error";
            string membershipText = publishedCopy ? "The published trace folder holds unexpected files; it was left in place."
                : "The staged trace folder holds unexpected files.";
            hashedDigests = new List<Digest>();
            List<Entry> entries = Enumerate(directory);
            if (entries.Count != expected.Count) throw new HelperFailure(membershipCode, membershipText);
            foreach (Digest digest in expected)
            {
                bool listed = false;
                foreach (Entry entry in entries) if (entry.Name == digest.Name && !entry.Directory && !entry.Reparse) listed = true;
                int status = 0;
                SafeFileHandle handle = listed ? NtOpen(directory, digest.Name, FILE_READ, FILE_SHARE_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE | FILE_SEQUENTIAL_ONLY, out status) : null;
                // Another program has a published file open (to write it, or through a hard link from elsewhere): its
                // bytes cannot be held stable, and the folder cannot be withdrawn under it. Like a foreign addition it
                // is someone else's change: conflict, left in place without a receipt.
                if (handle == null && publishedCopy && status == STATUS_SHARING_VIOLATION)
                    throw new HelperFailure("conflict", "A published trace is open in another program; the published folder was left in place.");
                if (handle == null) throw new HelperFailure("io-error", publishedCopy ? "A published trace is missing." : "A staged trace is missing.");
                if (publishedCopy) verifiedMembers.Add(handle);
                try
                {
                    RequireRegularFile(handle);
                    Digest actual = Copy(digest.Name, handle, null);
                    if (actual.Bytes != digest.Bytes || actual.Sha256 != digest.Sha256)
                        throw new HelperFailure("io-error", publishedCopy ? "A published trace does not match its source." : "A staged trace does not match its source.");
                    hashedDigests.Add(actual);
                }
                finally
                {
                    if (!publishedCopy) handle.Dispose();
                }
            }
            // Listed again after hashing, as DescribeDestination does: a file added during the hashes is not missed.
            List<Entry> after = Enumerate(directory);
            if (!SameEntries(entries, after)) throw new HelperFailure(membershipCode, membershipText);
            return after;
        }

        static object DescribeDestination(string name)
        {
            int status;
            SafeFileHandle handle = NtOpen(run, name, DIRECTORY_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, FILE_OPEN, 0, out status);
            if (handle == null)
            {
                if (status == STATUS_OBJECT_NAME_NOT_FOUND) return null;
                if (status == STATUS_SHARING_VIOLATION) throw new HelperFailure("io-error", "The run's trace folder is being renamed or deleted.");
                throw new HelperFailure("io-error", "The run's trace folder could not be opened.");
            }
            Hold(handle);
            FILE_ATTRIBUTE_TAG_INFO info = Tag(handle);
            Dictionary<string, object> description = new Dictionary<string, object>();
            description["directory"] = (info.FileAttributes & 0x10) != 0;
            description["reparse"] = (info.FileAttributes & 0x400) != 0;
            List<object> members = new List<object>();
            if ((info.FileAttributes & 0x10) != 0 && (info.FileAttributes & 0x400) == 0)
            {
                List<Entry> entries = Enumerate(handle);
                foreach (Entry entry in entries)
                {
                    Dictionary<string, object> item = new Dictionary<string, object>();
                    item["name"] = entry.Name;
                    item["directory"] = entry.Directory;
                    item["reparse"] = entry.Reparse;
                    if (!entry.Directory && !entry.Reparse)
                    {
                        SafeFileHandle member = NtOpen(handle, SafeName(entry.Name), FILE_READ, FILE_SHARE_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE | FILE_SEQUENTIAL_ONLY, out status);
                        // Classified as Verify does for a first publication: a published trace another program holds
                        // open incompatibly is someone else's change to the run (conflict, left untouched), not busy.
                        if (member == null && status == STATUS_SHARING_VIOLATION)
                            throw new HelperFailure("conflict", "A trace in the run's trace folder is open in another program; it was left untouched.");
                        if (member == null) throw new HelperFailure("io-error", "A trace in the run's trace folder could not be read.");
                        Hold(member);
                        RequireRegularFile(member);
                        Digest digest = Copy(entry.Name, member, null);
                        item["bytes"] = digest.Bytes;
                        item["sha256"] = digest.Sha256;
                    }
                    members.Add(item);
                }
                if (!SameEntries(entries, Enumerate(handle)))
                    throw new HelperFailure("conflict", "The run's trace folder changed during collection.");
            }
            description["members"] = members.ToArray();
            return description;
        }

        static bool SameEntries(List<Entry> first, List<Entry> second)
        {
            if (first.Count != second.Count) return false;
            Dictionary<string, Entry> remaining = new Dictionary<string, Entry>(StringComparer.OrdinalIgnoreCase);
            foreach (Entry entry in first) remaining[entry.Name] = entry;
            foreach (Entry entry in second)
            {
                Entry previous;
                if (!remaining.TryGetValue(entry.Name, out previous) || previous.Name != entry.Name
                    || previous.Directory != entry.Directory || previous.Reparse != entry.Reparse) return false;
                remaining.Remove(entry.Name);
            }
            return remaining.Count == 0;
        }

        static object ReadReceipt(string name)
        {
            int status;
            SafeFileHandle handle = NtOpen(run, name, FILE_READ, FILE_SHARE_READ, FILE_OPEN, FILE_NON_DIRECTORY_FILE, out status);
            if (handle == null)
            {
                if (status == STATUS_OBJECT_NAME_NOT_FOUND) return null;
                if (status == STATUS_FILE_IS_A_DIRECTORY || status == STATUS_STOPPED_ON_SYMLINK) throw new HelperFailure("unsafe-path", "The collection receipt is not a plain file.");
                throw new HelperFailure("io-error", "The collection receipt could not be read.");
            }
            Hold(handle);
            RequireRegularFile(handle);
            long length = Length(handle);
            if (length > ReceiptLimit) throw new HelperFailure("conflict", "The collection receipt is too large.");
            byte[] bytes = new byte[length];
            uint read;
            if (length > 0 && (!ReadFile(handle, bytes, (uint)length, out read, IntPtr.Zero) || read != length))
                throw new HelperFailure("io-error", "The collection receipt could not be read.");
            try
            {
                return new UTF8Encoding(false, true).GetString(bytes);
            }
            catch (DecoderFallbackException)
            {
                // Not a receipt this collector wrote, like malformed JSON or an oversized file: conflict, left untouched.
                throw new HelperFailure("conflict", "The collection receipt is not valid UTF-8 text.");
            }
        }

        static void SetDisposition(SafeFileHandle handle)
        {
            IntPtr info = Marshal.AllocHGlobal(4);
            try
            {
                Marshal.WriteInt32(info, 1);
                if (!SetFileInformationByHandle(handle, FileDispositionInfo, info, 1)) throw new HelperFailure("io-error", "Owned staging could not be removed.");
            }
            finally
            {
                Marshal.FreeHGlobal(info);
            }
        }

        // FILE_RENAME_INFORMATION with ReplaceIfExists = FALSE and the held parent as RootDirectory: no overwrite and no
        // path lookup above the run folder.
        static int Rename(SafeFileHandle item, SafeFileHandle parent, string name)
        {
            int pointer = IntPtr.Size;
            int nameOffset = pointer * 2 + 4;
            int size = nameOffset + name.Length * 2 + 2;
            IntPtr info = Marshal.AllocHGlobal(size);
            bool added = false;
            try
            {
                parent.DangerousAddRef(ref added);
                for (int index = 0; index < size; index += 1) Marshal.WriteByte(info, index, 0);
                Marshal.WriteIntPtr(info, pointer, parent.DangerousGetHandle());
                Marshal.WriteInt32(info, pointer * 2, name.Length * 2);
                Marshal.Copy(name.ToCharArray(), 0, IntPtr.Add(info, nameOffset), name.Length);
                IO_STATUS_BLOCK block;
                return NtSetInformationFile(item, out block, info, (uint)size, FileRenameInformation);
            }
            finally
            {
                if (added) parent.DangerousRelease();
                Marshal.FreeHGlobal(info);
            }
        }

        // Cleanup deletes only what this attempt created, each object re-checked by identity on the handle that deletes it.
        // An earlier attempt's staging or temporary receipt is never opened or deleted: nothing proves the collector still
        // owns it (a name proves nothing, and an identity recorded by a process that has gone, or one shared by a hard
        // link, is no record of who created the entry), so Node only reports it as a leftover.
        //
        // Deletes only the files this helper staged, each only while it is still the file created under that name, then
        // the folder itself. False when the folder could not be removed, for example because it holds someone else's file.
        static bool RemoveOwnStaging()
        {
            try
            {
                foreach (KeyValuePair<string, string> owned in stagedIdentities)
                {
                    int status;
                    SafeFileHandle child = NtOpen(staging, owned.Key, DELETE | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                        FILE_OPEN, FILE_NON_DIRECTORY_FILE, out status);
                    if (child == null) continue;
                    using (child) if (Identity(child) == owned.Value) SetDisposition(child);
                }
                SetDisposition(staging);
                return true;
            }
            catch (Exception)
            {
                return false;
            }
        }

        static void DiscardOwnStaging()
        {
            // A folder whose ownership could not be established, or that holds anything else, is kept as it is.
            if (staging == null || published || staging.IsClosed || stagingKept) return;
            RemoveOwnStaging();
            staging.Dispose();
            staging = null;
        }

        static void WriteReceipt(string temporary, string name, string text)
        {
            byte[] bytes = new UTF8Encoding(false).GetBytes(text);
            if (bytes.Length > ReceiptLimit) throw new HelperFailure("io-error", "The collection receipt is too large.");
            using (SafeFileHandle handle = Create(run, temporary, FILE_WRITE | DELETE, 0, FILE_NON_DIRECTORY_FILE))
            {
                bool renamed = false;
                try
                {
                    uint written;
                    if (!WriteFile(handle, bytes, (uint)bytes.Length, out written, IntPtr.Zero) || written != bytes.Length || !FlushFileBuffers(handle))
                        throw new HelperFailure("io-error", "The collection receipt could not be written.");
                    RequireStable();
                    int status = Rename(handle, run, name);
                    if (status == STATUS_OBJECT_NAME_COLLISION)
                        throw new HelperFailure("conflict", "A collection receipt appeared during collection; it was left untouched.");
                    if (status < 0) throw new HelperFailure("io-error", "The collection receipt could not be published (status 0x" + status.ToString("X8") + ").");
                    renamed = true;
                }
                finally
                {
                    if (!renamed) try { SetDisposition(handle); } catch (Exception) { }
                }
            }
        }
    }
}
`;
