// Privileged (host-side) handlers. The host capabilities this artifact
// needs are poppler tools over an uploaded PDF bank statement:
//   extractPdfText — `pdftotext` pulls the text layer out so the action
//                    layer can parse the lines with ctx.inference.
//   renderPdfPages — `pdftoppm` renders ONE page to a JPEG image so a
//                    scanned-image PDF (no text layer) can be treated
//                    exactly like photographed statement pages and read
//                    with vision OCR instead. One page per call keeps
//                    every privileged payload small (a multi-MB scanned
//                    statement's pages are returned one at a time) and
//                    isolates a bad page from the rest.
//
// CHUNKED TRANSFERS: both contracts take the PDF as a list of base64
// chunks (`pdfBase64Chunks`) instead of one big string. In production a
// real 3.3 MB statement (4.38 MB of base64 in a single privileged
// request) failed EVERY privileged call while a 3.09 MB statement
// (4.12 MB of base64) and a 2.1 MB one (2.80 MB) went through — the
// privileged channel drops oversized request frames somewhere between
// those sizes (the runtime's sibling channels cap frames at 4 MiB).
// The action layer therefore slices the base64 into ~1.2 MB chunks so
// no single privileged request frame comes anywhere near that ceiling,
// no matter how large the uploaded PDF is. The handler reassembles
// the chunks in order before touching poppler; chunk order is the
// array order, and the handler verifies the decoded size when the
// caller supplies `pdfByteLength`.

import {
definePrivilegedContracts,
definePrivilegedHandlers,
z,
} from "@hatch/space-sdk";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Render resolution for scanned pages. 150 DPI keeps dense statement
 *  small print legible to the vision model (a page read cleanly even at
 *  120 DPI in testing) while the page stays under common vision-input
 *  size limits: an A4 page at 150 DPI is 1240×1754 px and roughly
 *  0.2–0.4 MB of JPEG, versus 1654×2339 px at 200 DPI, whose height
 *  alone can exceed a 2048 px input cap and get the page rejected. */
const RENDER_DPI = 150;

/** The PDF arrives as ordered base64 chunks (see the chunked-transfer
 *  note above). One chunk of at most ~1.5 MB keeps each privileged
 *  request frame small; up to 40 chunks covers the action layer's
 *  40 MB base64 upload cap. `pdfByteLength` is the expected decoded
 *  PDF size in bytes, when the caller knows it; the handler refuses
 *  a reassembled file of any other size so a dropped or duplicated
 *  chunk can never silently corrupt the PDF. */

/** Reassemble chunked base64 into the PDF bytes, verifying the size. */
function decodePdfChunks(chunks: string[], expectedBytes?: number): Buffer {
  const bytes = Buffer.from(chunks.join(""), "base64");
  if (expectedBytes != null && bytes.byteLength !== expectedBytes) {
    throw new Error(
      `PDF 傳輸不完整：預期 ${expectedBytes} bytes，收到 ${bytes.byteLength} bytes`,
    );
  }
  return bytes;
}

async function pdfPageCount(pdfPath: string): Promise<number> {
  const info = Bun.spawn(["pdfinfo", pdfPath], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const infoText = await new Response(info.stdout).text();
  await info.exited;
  const pagesMatch = /^Pages:\s+(\d+)/m.exec(infoText);
  return pagesMatch ? Number(pagesMatch[1]) : 0;
}

export const Contracts = definePrivilegedContracts({
  extractPdfText: {
    request: z.object({
      /** Base64-encoded PDF bytes, sliced into ordered chunks by the
       *  caller; concatenating the chunks in order yields the full
       *  base64 of the file. */
      pdfBase64Chunks: z.array(z.string().max(1_500_000)).min(1).max(40),
      /** Expected decoded PDF size in bytes; the handler refuses a
       *  reassembled file of any other size. */
      pdfByteLength: z.number().int().nonnegative().optional(),
    }),
    response: z.object({
      /** Extracted text (layout preserved), possibly empty for scanned PDFs. */
      text: z.string(),
      pageCount: z.number().int().nonnegative(),
    }),
    capabilities: ["subprocess", "fs.temp"],
    timeoutMs: 60_000,
  },
  renderPdfPages: {
    request: z.object({
      /** Base64-encoded PDF bytes, sliced into ordered chunks by the
       *  caller; concatenating the chunks in order yields the full
       *  base64 of the file. */
      pdfBase64Chunks: z.array(z.string().max(1_500_000)).min(1).max(40),
      /** Expected decoded PDF size in bytes; the handler refuses a
       *  reassembled file of any other size. */
      pdfByteLength: z.number().int().nonnegative().optional(),
      /** 1-based page number to render. One page per call, so the
       *  response payload stays small no matter how large the PDF is,
       *  and one unreadable page cannot sink the others. */
      page: z.number().int().positive(),
    }),
    response: z.object({
      /** The rendered page as a single JPEG. Empty when the page is
       *  past the end of the PDF or could not be rendered. */
      images: z.array(
        z.object({
          dataBase64: z.string(),
          mimeType: z.string(),
        }),
      ),
      /** Total pages in the PDF (0 when pdfinfo could not read it). */
      pageCount: z.number().int().nonnegative(),
    }),
    capabilities: ["subprocess", "fs.temp"],
    timeoutMs: 60_000,
  },
});

export const PrivilegedHandlers = definePrivilegedHandlers(Contracts, {
  async extractPdfText(args) {
    const dir = await mkdtemp(join(tmpdir(), "stmt-pdf-"));
    const pdfPath = join(dir, "statement.pdf");
    const txtPath = join(dir, "statement.txt");
    try {
      await writeFile(
        pdfPath,
        decodePdfChunks(args.pdfBase64Chunks, args.pdfByteLength),
      );
      const pageCount = await pdfPageCount(pdfPath);

      const proc = Bun.spawn(["pdftotext", "-layout", pdfPath, txtPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const code = await proc.exited;
      if (code !== 0) {
        return { text: "", pageCount };
      }
      const file = Bun.file(txtPath);
      const text = (await file.exists()) ? await file.text() : "";
      // Cap the payload handed back to the action; statements are short.
      return { text: text.slice(0, 400_000), pageCount };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },

  async renderPdfPages(args) {
    const dir = await mkdtemp(join(tmpdir(), "stmt-pdf-img-"));
    const pdfPath = join(dir, "statement.pdf");
    try {
      await writeFile(
        pdfPath,
        decodePdfChunks(args.pdfBase64Chunks, args.pdfByteLength),
      );
      const pageCount = await pdfPageCount(pdfPath);

      // Render just the requested page (see RENDER_DPI for the size
      // reasoning); JPEG quality 85 keeps small print crisp.
      const proc = Bun.spawn(
        [
          "pdftoppm",
          "-jpeg",
          "-jpegopt",
          "quality=85",
          "-r",
          String(RENDER_DPI),
          "-f",
          String(args.page),
          "-l",
          String(args.page),
          pdfPath,
          join(dir, "page"),
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const code = await proc.exited;
      if (code !== 0) {
        return { images: [], pageCount };
      }
      const names = (await readdir(dir))
        .filter((n) => /^page-\d+\.jpg$/.test(n))
        .sort();
      const images: { dataBase64: string; mimeType: string }[] = [];
      for (const name of names) {
        const bytes = await Bun.file(join(dir, name)).arrayBuffer();
        // Skip an unexpectedly huge page rather than blowing the
        // payload handed back to the action.
        if (bytes.byteLength > 12_000_000) continue;
        images.push({
          dataBase64: Buffer.from(bytes).toString("base64"),
          mimeType: "image/jpeg",
        });
      }
      return { images, pageCount };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
});
