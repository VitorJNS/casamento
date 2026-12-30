import { handleStaffLogin } from "@/lib/staff-login";

export const runtime = "nodejs";
export const preferredRegion = "gru1";

export async function POST(request: Request) {
  return handleStaffLogin(request, "cerimonial", { success: true });
}
