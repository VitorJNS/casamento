import { get } from "@vercel/blob";
import { type NextRequest, NextResponse } from "next/server";

import { isAdminAuthenticated } from "@/lib/admin-auth";
import { isCerimonialAuthenticated } from "@/lib/cerimonial-auth";

export const runtime = "nodejs";
export const preferredRegion = "gru1";

function getDownloadFilename(pathname: string) {
  const lastSegment = pathname.split("/").pop() || "contrato.pdf";
  return lastSegment.replace(/^[0-9a-f-]+-/i, "") || "contrato.pdf";
}

export async function GET(request: NextRequest) {
  const authenticated =
    (await isAdminAuthenticated().catch(() => false)) ||
    (await isCerimonialAuthenticated().catch(() => false));

  if (!authenticated) {
    return NextResponse.json(
      {
        error: {
          code: "UNAUTHORIZED",
          message: "Nao autorizado.",
        },
      },
      { status: 401 },
    );
  }

  const pathname = request.nextUrl.searchParams.get("pathname");

  if (!pathname) {
    return NextResponse.json(
      {
        error: {
          code: "MISSING_PATHNAME",
          message: "Contrato nao informado.",
        },
      },
      { status: 400 },
    );
  }

  // So os PDFs enviados pelo cadastro de fornecedores (mesma regra do upload/delete).
  if (!pathname.startsWith("supplier-contracts/") || pathname.split("/").includes("..")) {
    return NextResponse.json(
      {
        error: {
          code: "INVALID_PATHNAME",
          message: "Contrato invalido.",
        },
      },
      { status: 400 },
    );
  }

  let result: Awaited<ReturnType<typeof get>>;
  try {
    result = await get(pathname, { access: "private" });
  } catch (error) {
    const notFound = error instanceof Error && /not ?found/i.test(`${error.name} ${error.message}`);
    if (!notFound) console.error("Nao foi possivel abrir o contrato no Blob.", error);
    return NextResponse.json(
      {
        error: {
          code: notFound ? "CONTRACT_NOT_FOUND" : "CONTRACT_VIEW_FAILED",
          message: notFound ? "Contrato nao encontrado." : "Nao foi possivel abrir o contrato agora.",
        },
      },
      { status: notFound ? 404 : 502 },
    );
  }

  if (result?.statusCode !== 200) {
    return new NextResponse("Contrato nao encontrado.", { status: 404 });
  }

  return new NextResponse(result.stream, {
    headers: {
      "Content-Disposition": `inline; filename="${getDownloadFilename(pathname)}"`,
      "Content-Type": result.blob.contentType || "application/pdf",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
