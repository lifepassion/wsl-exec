import { isUtf8 } from "node:buffer";

function safe(text) {
    return text.replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

export function clip(text, size, tail = false) {
    if (text.length <= size) return text;
    if (tail) return safe(text.slice(-size));
    const notice = "\n... [output truncated] ...\n";
    const available = size - notice.length;
    return (
        safe(text.slice(0, Math.ceil(available / 2))) +
        notice +
        safe(text.slice(-Math.floor(available / 2)))
    );
}

// A bounded prefix for summaries and byte-addressed ring for read_output.
export class Output {
    constructor(args, asyncJob) {
        this.limit = args.max_output_chars;
        this.encoding = args.encoding;
        this.tailOnly = ["tail", "file"].includes(args.output_mode);
        this.capacity = Math.max(asyncJob ? 262144 : 0, this.limit * 3);
        this.total = this.head = 0;
        this.prefix = Buffer.alloc(0);
        this.ring = Buffer.alloc(0);
    }

    append(chunk) {
        const cap = this.capacity;
        if (!this.tailOnly && this.head < cap) {
            const part = chunk.subarray(0, cap - this.head);
            if (this.prefix.length < this.head + part.length) {
                const buf = Buffer.allocUnsafe(
                    Math.min(cap, Math.max(4096, this.prefix.length * 2, this.head + part.length)),
                );
                this.prefix.copy(buf, 0, 0, this.head);
                this.prefix = buf;
            }
            this.head += part.copy(this.prefix, this.head);
        }
        if (this.ring.length < Math.min(cap, this.total + chunk.length)) {
            const buf = Buffer.allocUnsafe(
                Math.min(cap, Math.max(4096, this.ring.length * 2, this.total + chunk.length)),
            );
            this.ring.copy(buf, 0, 0, this.total);
            this.ring = buf;
        }
        const offset = this.total % cap;
        this.total += chunk.length;
        if (chunk.length > cap) chunk = chunk.subarray(-cap);
        const start = chunk.length === cap ? this.total % cap : offset;
        const count = chunk.copy(this.ring, start, 0, Math.min(chunk.length, cap - start));
        if (count < chunk.length) chunk.copy(this.ring, 0, count);
    }

    bytes(from, size) {
        const pos = from % this.capacity;
        if (pos + size <= this.capacity) return this.ring.subarray(pos, pos + size);
        return Buffer.concat([this.ring.subarray(pos), this.ring.subarray(0, pos + size - this.capacity)]);
    }

    read(offset, maxBytes, done) {
        const first = Math.max(0, this.total - this.capacity);
        const start = Math.min(this.total, Math.max(first, offset));
        let raw = this.bytes(start, Math.min(maxBytes, this.total - start));
        if (this.encoding === "utf8" && (!done || start + raw.length < this.total)) {
            // Wait for an incomplete final code point, including across worker frames.
            let i = raw.length - 1;
            while (i >= 0 && i >= raw.length - 4 && (raw[i] & 192) === 128) i--;
            if (i >= 0 && raw[i] >= 194 && raw[i] <= 244 && !isUtf8(raw.subarray(i))) {
                const width = raw[i] < 224 ? 2 : raw[i] < 240 ? 3 : 4;
                if (raw.length - i < width) raw = raw.subarray(0, i);
            }
        }
        return {
            text: raw.toString(this.encoding),
            next_offset: start + raw.length,
            dropped_bytes: Math.max(first - offset, 0),
            total_bytes: this.total,
        };
    }

    result() {
        const size = Math.min(this.total, this.capacity);
        const tail = this.bytes(this.total - size, size);
        if (this.encoding === "base64") {
            const n = Math.min(size, Math.floor(this.limit / 4) * 3);
            return [tail.subarray(size - n).toString("base64"), n < this.total];
        }
        const text =
            this.total > size && !this.tailOnly
                ? this.prefix.toString("utf8", 0, this.head) + tail.toString("utf8")
                : tail.toString("utf8");
        return [clip(text, this.limit, this.tailOnly), this.total > size || text.length > this.limit];
    }
}
