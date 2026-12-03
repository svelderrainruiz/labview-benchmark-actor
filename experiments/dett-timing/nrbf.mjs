// nrbf.mjs: a structural reader for MS-NRBF (.NET BinaryFormatter) streams such as a DETT trace (.det), #20.
//
//   decodeNrbf(bytes, limits?) -> { rootId, headerId, libraries, objects, messages, recordCount, consumedBytes, totalBytes }
//   deref(decoded, value)       -> the node a member value stands for (a string node gives its text)
//   resolve(decoded, value?)    -> a plain JSON tree, bounded, with cycles and missing objects marked
//
// It never deserializes: records become plain objects and no type is ever loaded, because BinaryFormatter data
// read by a type-instantiating reader is a known code-execution vector. It never recurses either: nested class and
// array records are filled from an explicit stack of bounded depth, and every count, length and string is checked
// against the bytes left and the limits before it is read. Each refusal is an NrbfError with a code and the byte
// offset of the record or field at fault; the reader consumes at least one byte per step, so it cannot hang.
//
// Nodes:  { kind: 'class', id, className, libraryId, library, offset, members }
//         { kind: 'string', id, offset, value }
//         { kind: 'array', id, offset, arrayType, lengths, lowerBounds, elementType, elements }
// A member or element is a primitive value, null, a nested node or an NrbfRef (a MemberReference). Nodes with a
// positive id are also in `objects`. BinaryFormatter gives value types (structs) non-positive ids, which may repeat
// and are never referenced, so those nodes live only where they are nested.
//
// Primitives: Boolean, the integers and the floats are numbers (an Int64 or UInt64 past 2^53 is a decimal
// string); Char and Decimal are strings; TimeSpan is { $timeSpanTicks } and DateTime { $dateTimeTicks, kind }, with
// the ticks as decimal strings.

export const NRBF_LIMITS = Object.freeze({
  maxInputBytes: 64 * 1024 * 1024,
  maxRecords: 1_000_000,
  maxDepth: 64,
  maxStringBytes: 1024 * 1024,
  maxArrayElements: 16 * 1024 * 1024,
});

export class NrbfError extends Error {
  constructor(code, offset, detail) {
    super(offset === null ? `${code}: ${detail}` : `${code} at byte ${offset}: ${detail}`);
    this.name = 'NrbfError';
    this.code = code;
    this.offset = offset;
  }
}

export class NrbfRef {
  constructor(id) {
    this.id = id;
  }

  toJSON() {
    return { $ref: this.id };
  }
}

const RECORD_NAMES = Object.freeze({
  0: 'SerializedStreamHeader',
  1: 'ClassWithId',
  2: 'SystemClassWithMembers',
  3: 'ClassWithMembers',
  4: 'SystemClassWithMembersAndTypes',
  5: 'ClassWithMembersAndTypes',
  6: 'BinaryObjectString',
  7: 'BinaryArray',
  8: 'MemberPrimitiveTyped',
  9: 'MemberReference',
  10: 'ObjectNull',
  11: 'MessageEnd',
  12: 'BinaryLibrary',
  13: 'ObjectNullMultiple256',
  14: 'ObjectNullMultiple',
  15: 'ArraySinglePrimitive',
  16: 'ArraySingleObject',
  17: 'ArraySingleString',
  21: 'MethodCall',
  22: 'MethodReturn',
});
const ARRAY_TYPES = Object.freeze(['single', 'jagged', 'rectangular', 'singleOffset', 'jaggedOffset', 'rectangularOffset']);
const DATE_KINDS = Object.freeze(['Unspecified', 'Utc', 'Local', 'LocalAmbiguousDst']);
// The fewest bytes one value of each PrimitiveTypeEnumeration code takes (4 is unused; Null and String are never
// array elements).
const PRIMITIVE_MIN_BYTES = Object.freeze([0, 1, 1, 1, 0, 2, 8, 2, 4, 8, 1, 4, 8, 8, 2, 4, 8, 0, 1]);
// The records an ArraySingleString element may be: a string, a reference or nulls.
const STRING_ELEMENT_RECORDS = new Set([6, 9, 10, 13, 14]);
const DECIMAL_TEXT = /^-?\d{1,30}(\.\d{1,30})?$/;
const MAX_DATE_TICKS = 3155378975999999999n; // 9999-12-31T23:59:59.9999999
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function asBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new TypeError('decodeNrbf: expected a Uint8Array, Buffer or ArrayBuffer');
}

function int64Value(big) {
  return big >= -MAX_SAFE && big <= MAX_SAFE ? Number(big) : big.toString();
}

function decodeUtf8(bytes, at) {
  try {
    return UTF8.decode(bytes);
  } catch {
    throw new NrbfError('bad-utf8', at, 'the text is not valid UTF-8');
  }
}

class Reader {
  constructor(bytes, limits) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
    this.limits = limits;
  }

  left() {
    return this.bytes.length - this.pos;
  }

  need(n) {
    if (n > this.bytes.length - this.pos) throw new NrbfError('truncated', this.pos, `needs ${n} byte(s), ${this.left()} left`);
  }

  u8() {
    this.need(1);
    return this.bytes[this.pos++];
  }

  i8() {
    this.need(1);
    return this.view.getInt8(this.pos++);
  }

  i16() {
    this.need(2);
    const v = this.view.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  u16() {
    this.need(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  i32() {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u32() {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  i64() {
    this.need(8);
    const v = this.view.getBigInt64(this.pos, true);
    this.pos += 8;
    return v;
  }

  u64() {
    this.need(8);
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  f32() {
    this.need(4);
    const v = this.view.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  f64() {
    this.need(8);
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  // LengthPrefixedString: a 7-bit encoded length of at most 5 bytes (so at most 2^31 - 1), then UTF-8.
  string() {
    const at = this.pos;
    let length = 0;
    for (let k = 0; ; k += 1) {
      const b = this.u8();
      if (k === 4) {
        if (b > 0x07) throw new NrbfError('bad-lps', at, 'the 7-bit string length runs past 5 bytes or 2^31 - 1');
        length += b * 2 ** 28;
        break;
      }
      length += (b & 0x7f) * 2 ** (7 * k);
      if ((b & 0x80) === 0) break;
    }
    if (length > this.limits.maxStringBytes) {
      throw new NrbfError('limit-string', at, `a ${length}-byte string is over the ${this.limits.maxStringBytes}-byte limit`);
    }
    this.need(length);
    const start = this.pos;
    this.pos += length;
    return decodeUtf8(this.bytes.subarray(start, start + length), start);
  }

  // A Char is one UTF-8 encoded character of 1 to 4 bytes.
  char() {
    const at = this.pos;
    const b = this.u8();
    const size = b < 0x80 ? 1 : b >= 0xc2 && b < 0xe0 ? 2 : b >= 0xe0 && b < 0xf0 ? 3 : b >= 0xf0 && b < 0xf5 ? 4 : 0;
    if (size === 0) throw new NrbfError('bad-utf8', at, `byte 0x${b.toString(16)} cannot start a UTF-8 character`);
    this.need(size - 1);
    this.pos = at + size;
    return decodeUtf8(this.bytes.subarray(at, at + size), at);
  }
}

/** Decode an MS-NRBF stream into plain nodes. Throws an NrbfError on any limit, malformed or unknown record. */
export function decodeNrbf(input, limits = {}) {
  const lim = { ...NRBF_LIMITS, ...limits };
  const bytes = asBytes(input);
  if (bytes.length > lim.maxInputBytes) {
    throw new NrbfError('limit-input', 0, `${bytes.length} bytes is over the ${lim.maxInputBytes}-byte limit`);
  }
  const r = new Reader(bytes, lim);
  const objects = new Map();
  const classMeta = new Map();
  const libraries = new Map();
  const references = [];
  const messages = [];
  const stack = [];
  let recordCount = 0;
  let elementCount = 0;

  const nextRecord = () => {
    const at = r.pos;
    const type = r.u8();
    recordCount += 1;
    if (recordCount > lim.maxRecords) throw new NrbfError('limit-records', at, `more than ${lim.maxRecords} records`);
    return type;
  };
  const unexpected = (type, at, where) => (RECORD_NAMES[type] === undefined
    ? new NrbfError('unknown-record-type', at, `record type ${type}`)
    : new NrbfError('unexpected-record', at, `${RECORD_NAMES[type]} ${where}`));
  const register = (node) => {
    if (node.id > 0) {
      if (objects.has(node.id)) throw new NrbfError('duplicate-id', node.offset, `object id ${node.id} is defined twice`);
      objects.set(node.id, node);
    }
    return node;
  };
  const enter = (frame, at) => {
    if (frame === null) return;
    if (stack.length >= lim.maxDepth) throw new NrbfError('limit-depth', at, `records nest deeper than ${lim.maxDepth}`);
    stack.push(frame);
  };
  const reserve = (n, at) => {
    elementCount += n;
    if (elementCount > lim.maxArrayElements) {
      throw new NrbfError('limit-elements', at, `the arrays hold more than ${lim.maxArrayElements} elements in all`);
    }
  };
  const library = (at) => {
    const id = r.i32();
    const name = r.string();
    if (libraries.has(id)) throw new NrbfError('duplicate-library', at, `library ${id} is defined twice`);
    libraries.set(id, name);
  };
  const libraryId = () => {
    const at = r.pos;
    const id = r.i32();
    if (!libraries.has(id)) throw new NrbfError('unknown-library', at, `library ${id} has no BinaryLibrary record before it`);
    return id;
  };
  const primitiveType = (allowNullAndString) => {
    const at = r.pos;
    const p = r.u8();
    if (p < 1 || p > 18 || p === 4) throw new NrbfError('unknown-primitive-type', at, `primitive type ${p}`);
    if (!allowNullAndString && p >= 17) {
      throw new NrbfError('bad-primitive', at, `primitive type ${p} (${p === 17 ? 'Null' : 'String'}) is not allowed here`);
    }
    return p;
  };
  const primitive = (p) => {
    switch (p) {
      case 1: {
        const at = r.pos;
        const b = r.u8();
        if (b > 1) throw new NrbfError('bad-boolean', at, `a Boolean of ${b}`);
        return b === 1;
      }
      case 2: return r.u8();
      case 3: return r.char();
      case 5: {
        const at = r.pos;
        const text = r.string();
        if (!DECIMAL_TEXT.test(text)) throw new NrbfError('bad-decimal', at, `a ${text.length}-character Decimal that is not a decimal number`);
        return text;
      }
      case 6: return r.f64();
      case 7: return r.i16();
      case 8: return r.i32();
      case 9: return int64Value(r.i64());
      case 10: return r.i8();
      case 11: return r.f32();
      case 12: return { $timeSpanTicks: r.i64().toString() };
      case 13: {
        const at = r.pos;
        const raw = r.u64();
        const ticks = raw & 0x3fffffffffffffffn;
        if (ticks > MAX_DATE_TICKS) throw new NrbfError('bad-datetime', at, 'DateTime ticks past 9999-12-31');
        return { $dateTimeTicks: ticks.toString(), kind: DATE_KINDS[Number(raw >> 62n)] };
      }
      case 14: return r.u16();
      case 15: return r.u32();
      case 16: return int64Value(r.u64());
      case 17: return null;
      default: return r.string(); // 18, String; primitiveType() admits nothing else
    }
  };
  const binaryType = () => {
    const at = r.pos;
    const bt = r.u8();
    if (bt > 7) throw new NrbfError('unknown-binary-type', at, `binary type ${bt}`);
    return bt;
  };
  // The additional type information of MemberTypeInfo and BinaryArray, in their order.
  const typeInfo = (bt) => {
    if (bt === 0 || bt === 7) return { binaryType: bt, primitive: primitiveType(false) };
    if (bt === 3) return { binaryType: bt, className: r.string() };
    if (bt === 4) {
      const className = r.string();
      return { binaryType: bt, className, libraryId: libraryId() };
    }
    return { binaryType: bt };
  };

  const classRecord = (type, at) => {
    const id = r.i32();
    let meta;
    if (type === 1) {
      const metaAt = r.pos;
      const metadataId = r.i32();
      meta = classMeta.get(metadataId);
      if (meta === undefined) {
        throw new NrbfError('unknown-metadata-id', metaAt, `ClassWithId takes the metadata of object ${metadataId}, which no class record before it defines`);
      }
    } else {
      const className = r.string();
      const countAt = r.pos;
      const count = r.i32();
      if (count < 0 || count > r.left()) throw new NrbfError('limit-members', countAt, `${count} members with ${r.left()} bytes left`);
      const names = [];
      const seen = new Set();
      for (let k = 0; k < count; k += 1) {
        const nameAt = r.pos;
        const name = r.string();
        if (seen.has(name)) throw new NrbfError('duplicate-member', nameAt, `member ${k} repeats the name of an earlier member`);
        seen.add(name);
        names.push(name);
      }
      let types = null;
      if (type === 4 || type === 5) {
        const binaryTypes = [];
        for (let k = 0; k < count; k += 1) binaryTypes.push(binaryType());
        types = binaryTypes.map(typeInfo);
      }
      meta = { className, names, types, libraryId: type === 3 || type === 5 ? libraryId() : null };
      // A later class record with the same (struct) id replaces the metadata, as .NET's reader does.
      classMeta.set(id, meta);
    }
    const node = register({
      kind: 'class',
      id,
      className: meta.className,
      libraryId: meta.libraryId,
      library: meta.libraryId === null ? null : libraries.get(meta.libraryId),
      offset: at,
      members: Object.create(null),
    });
    return { node, frame: meta.names.length > 0 ? { kind: 'class', node, meta, index: 0, count: meta.names.length } : null };
  };

  const arrayRecord = (id, at, arrayType, lengths, lowerBounds, elementType, stringsOnly) => {
    let total = 1;
    for (const length of lengths) total *= length;
    const left = r.left();
    if (elementType.binaryType === 0) {
      const p = elementType.primitive;
      if (total * PRIMITIVE_MIN_BYTES[p] > left) throw new NrbfError('limit-array', at, `${total} primitive elements with ${left} bytes left`);
    } else if (total > left) {
      throw new NrbfError('limit-array', at, `${total} elements with ${left} bytes left`);
    }
    const byteArray = elementType.binaryType === 0 && elementType.primitive === 2;
    // A byte array is one copy of its input bytes; every other element becomes a JS value and counts.
    if (!byteArray) reserve(total, at);
    const node = register({ kind: 'array', id, offset: at, arrayType, lengths, lowerBounds, elementType, elements: [] });
    if (elementType.binaryType === 0) {
      const p = elementType.primitive;
      if (byteArray) {
        node.elements = new Uint8Array(r.bytes.subarray(r.pos, r.pos + total));
        r.pos += total;
      } else {
        for (let k = 0; k < total; k += 1) node.elements.push(primitive(p));
      }
      return { node, frame: null };
    }
    return { node, frame: total > 0 ? { kind: 'array', node, index: 0, count: total, stringsOnly } : null };
  };
  const arraySingle = (type, at) => {
    const id = r.i32();
    const lengthAt = r.pos;
    const length = r.i32();
    if (length < 0) throw new NrbfError('bad-length', lengthAt, `array length ${length}`);
    const elementType = type === 15 ? { binaryType: 0, primitive: primitiveType(false) } : { binaryType: type === 16 ? 2 : 1 };
    return arrayRecord(id, at, 'single', [length], null, elementType, type === 17);
  };
  const binaryArray = (at) => {
    const id = r.i32();
    const typeAt = r.pos;
    const arrayType = r.u8();
    if (arrayType > 5) throw new NrbfError('bad-array-type', typeAt, `binary array type ${arrayType}`);
    const rankAt = r.pos;
    const rank = r.i32();
    if (rank < 1 || rank > 32) throw new NrbfError('bad-rank', rankAt, `rank ${rank}`);
    const lengths = [];
    for (let k = 0; k < rank; k += 1) {
      const lengthAt = r.pos;
      const length = r.i32();
      if (length < 0) throw new NrbfError('bad-length', lengthAt, `array length ${length}`);
      lengths.push(length);
    }
    let lowerBounds = null;
    if (arrayType >= 3) {
      lowerBounds = [];
      for (let k = 0; k < rank; k += 1) lowerBounds.push(r.i32());
    }
    const elementType = typeInfo(binaryType());
    return arrayRecord(id, at, ARRAY_TYPES[arrayType], lengths, lowerBounds, elementType, false);
  };
  const stringRecord = (at) => {
    const id = r.i32();
    const value = r.string();
    return register({ kind: 'string', id, offset: at, value });
  };

  // The record for the next slot of `frame`: { value, frame (a new container to fill, or null), nulls, at }.
  const valueRecord = (frame) => {
    for (;;) {
      const at = r.pos;
      const type = nextRecord();
      if (frame.stringsOnly && !STRING_ELEMENT_RECORDS.has(type)) throw unexpected(type, at, 'in a string array');
      switch (type) {
        case 12:
          library(at);
          continue;
        case 1: case 2: case 3: case 4: case 5: {
          const made = classRecord(type, at);
          return { value: made.node, frame: made.frame, nulls: 0, at };
        }
        case 6:
          return { value: stringRecord(at), frame: null, nulls: 0, at };
        case 7: {
          const made = binaryArray(at);
          return { value: made.node, frame: made.frame, nulls: 0, at };
        }
        case 15: case 16: case 17: {
          const made = arraySingle(type, at);
          return { value: made.node, frame: made.frame, nulls: 0, at };
        }
        case 8:
          return { value: primitive(primitiveType(false)), frame: null, nulls: 0, at };
        case 9: {
          const id = r.i32();
          references.push([id, at]);
          return { value: new NrbfRef(id), frame: null, nulls: 0, at };
        }
        case 10:
          return { value: null, frame: null, nulls: 0, at };
        case 13: case 14: {
          if (frame.kind !== 'array') throw unexpected(type, at, 'outside an array');
          const count = type === 13 ? r.u8() : r.i32();
          if (count < 1) throw new NrbfError('bad-null-run', at, `a run of ${count} nulls`);
          const slots = frame.count - frame.index;
          if (count > slots) throw new NrbfError('null-run-overflow', at, `${count} nulls for ${slots} slot(s) left`);
          return { value: null, frame: null, nulls: count, at };
        }
        default:
          throw unexpected(type, at, 'where a value belongs');
      }
    }
  };

  const stringWithCode = () => {
    const at = r.pos;
    const p = r.u8();
    if (p !== 18) throw new NrbfError('bad-primitive', at, `StringValueWithCode has primitive type ${p}, not 18`);
    return r.string();
  };
  const valueWithCode = () => primitive(primitiveType(true));
  const valuesWithCode = () => {
    const at = r.pos;
    const length = r.i32();
    if (length < 0 || length > r.left()) throw new NrbfError('limit-array', at, `${length} arguments with ${r.left()} bytes left`);
    reserve(length, at);
    const values = [];
    for (let k = 0; k < length; k += 1) values.push(valueWithCode());
    return values;
  };
  const methodCall = (at) => {
    const flags = r.i32();
    const message = { kind: 'methodCall', offset: at, flags, methodName: stringWithCode(), typeName: stringWithCode() };
    if (flags & 0x20) message.callContext = stringWithCode();
    if (flags & 0x2) message.args = valuesWithCode();
    return message;
  };
  const methodReturn = (at) => {
    const flags = r.i32();
    const message = { kind: 'methodReturn', offset: at, flags };
    if (flags & 0x800) message.returnValue = valueWithCode();
    if (flags & 0x20) message.callContext = stringWithCode();
    if (flags & 0x2) message.args = valuesWithCode();
    return message;
  };

  const first = nextRecord();
  if (first !== 0) throw new NrbfError('bad-header', 0, `the stream starts with record type ${first}, not a SerializedStreamHeader`);
  const rootId = r.i32();
  const headerId = r.i32();
  const majorVersion = r.i32();
  const minorVersion = r.i32();
  if (majorVersion !== 1 || minorVersion !== 0) {
    throw new NrbfError('bad-header', 9, `format version ${majorVersion}.${minorVersion}, not 1.0`);
  }

  for (;;) {
    const frame = stack.length > 0 ? stack[stack.length - 1] : null;
    if (frame === null) {
      const at = r.pos;
      const type = nextRecord();
      if (type === 11) break;
      switch (type) {
        case 12: library(at); break;
        case 21: messages.push(methodCall(at)); break;
        case 22: messages.push(methodReturn(at)); break;
        case 1: case 2: case 3: case 4: case 5: enter(classRecord(type, at).frame, at); break;
        case 6: stringRecord(at); break;
        case 7: enter(binaryArray(at).frame, at); break;
        case 15: case 16: case 17: enter(arraySingle(type, at).frame, at); break;
        default: throw unexpected(type, at, 'at the top level');
      }
      continue;
    }
    if (frame.index >= frame.count) {
      stack.pop();
      continue;
    }
    if (frame.kind === 'class') {
      const name = frame.meta.names[frame.index];
      const type = frame.meta.types === null ? null : frame.meta.types[frame.index];
      if (type !== null && type.binaryType === 0) {
        frame.node.members[name] = primitive(type.primitive);
        frame.index += 1;
        continue;
      }
      const v = valueRecord(frame);
      frame.node.members[name] = v.value;
      frame.index += 1;
      enter(v.frame, v.at);
    } else {
      const v = valueRecord(frame);
      if (v.nulls > 0) {
        for (let k = 0; k < v.nulls; k += 1) frame.node.elements.push(null);
        frame.index += v.nulls;
      } else {
        frame.node.elements.push(v.value);
        frame.index += 1;
      }
      enter(v.frame, v.at);
    }
  }

  for (const [id, at] of references) {
    if (!objects.has(id)) throw new NrbfError('dangling-reference', at, `a reference to object ${id}, which the stream never defines`);
  }
  if (rootId !== 0 && !objects.has(rootId)) throw new NrbfError('missing-root', 1, `the root object ${rootId} is not in the stream`);
  return {
    rootId,
    headerId,
    majorVersion,
    minorVersion,
    libraries,
    objects,
    messages,
    recordCount,
    consumedBytes: r.pos,
    totalBytes: bytes.length,
  };
}

function isNode(v) {
  return v !== null && typeof v === 'object' && (v.kind === 'class' || v.kind === 'array' || v.kind === 'string') && 'offset' in v;
}

/** The node a member value stands for: a reference is looked up (undefined when missing), a string node gives its text. */
export function deref(decoded, value) {
  const node = value instanceof NrbfRef ? decoded.objects.get(value.id) : value;
  return isNode(node) && node.kind === 'string' ? node.value : node;
}

/**
 * A plain JSON tree of `value` (the root by default): classes become { $class, ...members }, arrays become lists
 * (a byte array becomes { $base64 }), references are followed. A reference back into its own path becomes
 * { $cycle: id } and a missing one { $missing: id }. Deeper than maxDepth or more than maxNodes values throws.
 */
export function resolve(decoded, value = new NrbfRef(decoded.rootId), options = {}) {
  const maxDepth = options.maxDepth ?? NRBF_LIMITS.maxDepth;
  const maxNodes = options.maxNodes ?? 1_000_000;
  const onPath = new Set();
  let visited = 0;
  const walk = (v, depth) => {
    visited += 1;
    if (visited > maxNodes) throw new NrbfError('limit-resolve-nodes', null, `the tree has more than ${maxNodes} values`);
    if (depth > maxDepth) throw new NrbfError('limit-depth', null, `the tree nests deeper than ${maxDepth}`);
    let node = v;
    if (v instanceof NrbfRef) {
      node = decoded.objects.get(v.id);
      if (node === undefined) return { $missing: v.id };
    }
    if (!isNode(node)) return node;
    if (node.kind === 'string') return node.value;
    if (onPath.has(node)) return { $cycle: node.id };
    onPath.add(node);
    let out;
    if (node.kind === 'array') {
      out = node.elements instanceof Uint8Array
        ? { $base64: Buffer.from(node.elements.buffer, node.elements.byteOffset, node.elements.byteLength).toString('base64') }
        : node.elements.map((element) => walk(element, depth + 1));
    } else {
      out = Object.create(null);
      out.$class = node.className;
      for (const name of Object.keys(node.members)) out[name] = walk(node.members[name], depth + 1);
    }
    onPath.delete(node);
    return out;
  };
  return walk(value, 0);
}
