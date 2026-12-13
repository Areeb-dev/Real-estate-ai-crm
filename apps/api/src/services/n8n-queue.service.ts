import {
  CallStatus,
  CampaignLeadStatus,
  CampaignStatus,
  Prisma,
  PropertyType,
  PurchasePreference,
} from "@prisma/client";
import { prisma } from "../config/prisma";
import { AppError } from "../utils/errors";
import { emitCallUpdate, emitDashboardRefresh } from "../sockets";
import { analyzeTranscriptLocally, hasMeaningfulConversation } from "./analysis.service";

/**
 * Thin data helpers for n8n. Orchestration (looping, pacing, retries) lives in n8n —
 * these endpoints only read/write CRM records.
 */

export async function getOutboundQueue(input?: {
  campaignId?: string;
  statuses?: string[];
  limit?: number;
}) {
  const limit = Math.min(100, Math.max(1, input?.limit ?? 25));
  const statusFilter = (input?.statuses?.length
    ? input.statuses
    : ["PENDING", "QUEUED", "MISSED"]) as CampaignLeadStatus[];

  const where: Prisma.CampaignLeadWhereInput = {
    status: { in: statusFilter },
    campaign: {
      status: { in: [CampaignStatus.RUNNING, CampaignStatus.SCHEDULED] },
      ...(input?.campaignId ? { id: input.campaignId } : {}),
    },
  };

  const items = await prisma.campaignLead.findMany({
    where,
    take: limit,
    orderBy: [{ scheduledAt: "asc" }, { createdAt: "asc" }],
    include: {
      lead: true,
      campaign: {
        select: {
          id: true,
          name: true,
          status: true,
          assistantId: true,
          phoneNumberId: true,
          maxRetries: true,
        },
      },
    },
  });

  return items.map((row) => ({
    campaignLeadId: row.id,
    campaignId: row.campaignId,
    campaignName: row.campaign.name,
    assistantId: row.campaign.assistantId,
    phoneNumberId: row.campaign.phoneNumberId,
    maxRetries: row.campaign.maxRetries,
    attempts: row.attempts,
    lead: {
      id: row.lead.id,
      name: row.lead.name,
      phone: row.lead.phone,
      email: row.lead.email,
      status: row.lead.status,
      preferredLocation: row.lead.preferredLocation,
      propertyType: row.lead.propertyType,
      budgetMin: row.lead.budgetMin,
      budgetMax: row.lead.budgetMax,
      purchasePreference: row.lead.purchasePreference,
      notes: row.lead.notes,
    },
  }));
}

export async function recordOutboundCallStarted(input: {
  leadId: string;
  campaignId?: string;
  campaignLeadId?: string;
  vapiCallId: string;
  customerPhone?: string;
  customerName?: string;
  rawPayload?: unknown;
}) {
  if (!input.vapiCallId) throw new AppError("vapiCallId is required", 400);

  const lead = await prisma.lead.findUnique({ where: { id: input.leadId } });
  if (!lead) throw new AppError("Lead not found", 404);

  const call = await prisma.call.upsert({
    where: { vapiCallId: input.vapiCallId },
    create: {
      vapiCallId: input.vapiCallId,
      leadId: lead.id,
      campaignId: input.campaignId,
      customerName: input.customerName || lead.name,
      customerPhone: input.customerPhone || lead.phone,
      direction: "outbound",
      status: CallStatus.RINGING,
      startedAt: new Date(),
      rawPayload: (input.rawPayload as Prisma.InputJsonValue) ?? undefined,
    },
    update: {
      leadId: lead.id,
      campaignId: input.campaignId,
      status: CallStatus.RINGING,
      rawPayload: (input.rawPayload as Prisma.InputJsonValue) ?? undefined,
    },
  });

  if (input.campaignLeadId) {
    await prisma.campaignLead.update({
      where: { id: input.campaignLeadId },
      data: {
        status: CampaignLeadStatus.CALLING,
        attempts: { increment: 1 },
        lastCallId: call.id,
        lastError: null,
      },
    });
  } else if (input.campaignId) {
    await prisma.campaignLead.updateMany({
      where: { campaignId: input.campaignId, leadId: lead.id },
      data: {
        status: CampaignLeadStatus.CALLING,
        attempts: { increment: 1 },
        lastCallId: call.id,
        lastError: null,
      },
    });
  }

  emitCallUpdate(call);
  emitDashboardRefresh();
  return call;
}

export async function recordOutboundCallResult(input: {
  vapiCallId?: string;
  callId?: string;
  /** Lookup fallback when vapiCallId is missing/wrong */
  customerPhone?: string;
  phone?: string;
  status?: string;
  durationSeconds?: number;
  recordingUrl?: string;
  transcript?: string;
  summary?: string;
  interestScore?: number;
  interestLevel?: string;
  leadStatus?: string;
  recommendedAction?: string;
  extractedRequirements?: unknown;
  propertyType?: string;
  location?: string;
  budgetMin?: number;
  budgetMax?: number;
  purchaseTimeline?: string;
  customerIntent?: string;
  rawPayload?: unknown;
}) {
  let call = input.callId
    ? await prisma.call.findUnique({ where: { id: input.callId } })
    : input.vapiCallId
      ? await prisma.call.findUnique({ where: { vapiCallId: input.vapiCallId } })
      : null;

  // Fallback: find latest call for this phone (n8n often has phone even when vapi id mismatches)
  if (!call) {
    const phone = input.customerPhone || input.phone;
    if (phone) {
      call = await findLatestCallByPhone(phone);
    }
  }

  if (!call) {
    throw new AppError(
      "Call not found. Pass callId, vapiCallId, or customerPhone/phone.",
      404
    );
  }

  // If we matched by phone and a new vapiCallId was provided, attach it when free
  if (input.vapiCallId && call.vapiCallId !== input.vapiCallId) {
    const taken = await prisma.call.findUnique({
      where: { vapiCallId: input.vapiCallId },
      select: { id: true },
    });
    if (!taken) {
      call = await prisma.call.update({
        where: { id: call.id },
        data: { vapiCallId: input.vapiCallId },
      });
    }
  }

  const statusMap: Record<string, CallStatus> = {
    completed: CallStatus.COMPLETED,
    ended: CallStatus.COMPLETED,
    COMPLETED: CallStatus.COMPLETED,
    missed: CallStatus.MISSED,
    MISSED: CallStatus.MISSED,
    "no-answer": CallStatus.MISSED,
    failed: CallStatus.FAILED,
    FAILED: CallStatus.FAILED,
    in_progress: CallStatus.IN_PROGRESS,
    IN_PROGRESS: CallStatus.IN_PROGRESS,
  };

  const extracted =
    input.extractedRequirements && typeof input.extractedRequirements === "object"
      ? (input.extractedRequirements as Record<string, unknown>)
      : {};

  const conversation = hasMeaningfulConversation(input.transcript);

  // Fill Property / Location / Budget / Timeline / Intent from payload, extractedRequirements,
  // or by parsing summary+transcript (n8n often only sends free-text summary).
  const derived = analyzeTranscriptLocally(
    [input.transcript, input.summary].filter(Boolean).join("\n"),
    call.customerName
  );

  // n8n sometimes marks answered calls MISSED with empty summary/score=0.
  // Prefer derived analysis whenever the payload analysis is empty/zero but transcript exists.
  const payloadSummary = asNonEmptyString(input.summary);
  const payloadAction = asNonEmptyString(input.recommendedAction);
  const payloadScore =
    input.interestScore != null && Number.isFinite(Number(input.interestScore))
      ? Number(input.interestScore)
      : null;
  const analysisEmpty =
    !payloadSummary && (payloadScore == null || payloadScore === 0) && !payloadAction;

  const summary = payloadSummary || (conversation || analysisEmpty ? derived.summary : undefined);
  const interestScore =
    !analysisEmpty && payloadScore != null ? payloadScore : derived.interestScore;
  const interestLevel =
    asNonEmptyString(input.interestLevel) && !analysisEmpty
      ? input.interestLevel
      : derived.interestLevel;
  const recommendedAction =
    payloadAction || (conversation || analysisEmpty ? derived.recommendedAction : undefined);

  let nextStatus = input.status
    ? statusMap[input.status] || CallStatus.COMPLETED
    : CallStatus.COMPLETED;
  if (
    conversation &&
    (nextStatus === CallStatus.MISSED || nextStatus === CallStatus.FAILED)
  ) {
    nextStatus = CallStatus.COMPLETED;
  }

  let leadStatus = asNonEmptyString(input.leadStatus);
  if (conversation && (!leadStatus || leadStatus === "PENDING") && analysisEmpty) {
    if (interestScore >= 75) leadStatus = "INTERESTED";
    else if (interestScore >= 50) leadStatus = "FOLLOW_UP";
  }

  const propertyType = parseEnum(
    PropertyType,
    input.propertyType ?? extracted.propertyType ?? derived.propertyType
  );
  const customerIntent = parseEnum(
    PurchasePreference,
    input.customerIntent ?? extracted.customerIntent ?? extracted.intent ?? derived.customerIntent
  );
  const location =
    asNonEmptyString(input.location) ||
    asNonEmptyString(extracted.location) ||
    derived.location;
  const purchaseTimeline =
    asNonEmptyString(input.purchaseTimeline) ||
    asNonEmptyString(extracted.purchaseTimeline) ||
    asNonEmptyString(extracted.timeline) ||
    derived.purchaseTimeline;
  const budgetMin =
    asFiniteNumber(input.budgetMin) ??
    asFiniteNumber(extracted.budgetMin) ??
    derived.budgetMin;
  const budgetMax =
    asFiniteNumber(input.budgetMax) ??
    asFiniteNumber(extracted.budgetMax) ??
    derived.budgetMax;

  const mergedExtracted: Record<string, unknown> = {
    ...derived.extractedRequirements,
    ...extracted,
    callAccepted: conversation || Boolean(extracted.callAccepted),
    interested:
      interestScore >= 50 || Boolean(extracted.interested) || leadStatus === "INTERESTED",
    propertyType: propertyType ?? null,
    location: location ?? null,
    budgetMin: budgetMin ?? null,
    budgetMax: budgetMax ?? null,
    purchaseTimeline: purchaseTimeline ?? null,
    customerIntent: customerIntent ?? null,
  };

  const updated = await prisma.call.update({
    where: { id: call.id },
    data: {
      status: nextStatus,
      endedAt: new Date(),
      durationSeconds: input.durationSeconds ?? undefined,
      recordingUrl: asNonEmptyString(input.recordingUrl) || undefined,
      summary: summary || undefined,
      interestScore,
      interestLevel: (interestLevel as never) || undefined,
      rawPayload: (input.rawPayload as Prisma.InputJsonValue) ?? undefined,
    },
  });

  if (asNonEmptyString(input.transcript)) {
    await prisma.callTranscript.upsert({
      where: { callId: call.id },
      create: { callId: call.id, content: input.transcript! },
      update: { content: input.transcript! },
    });
  }

  if (summary || interestScore != null || conversation) {
    await prisma.callAnalysis.upsert({
      where: { callId: call.id },
      create: {
        callId: call.id,
        summary: summary || undefined,
        propertyType: propertyType ?? undefined,
        location,
        budgetMin,
        budgetMax,
        purchaseTimeline,
        customerIntent: customerIntent ?? PurchasePreference.UNKNOWN,
        interestScore: interestScore ?? 0,
        interestLevel: (interestLevel as never) || "UNKNOWN",
        recommendedAction: recommendedAction || undefined,
        extractedRequirements: mergedExtracted as Prisma.InputJsonValue,
      },
      update: {
        summary: summary || undefined,
        propertyType: propertyType ?? undefined,
        location,
        budgetMin,
        budgetMax,
        purchaseTimeline,
        customerIntent: customerIntent ?? undefined,
        interestScore: interestScore ?? 0,
        interestLevel: (interestLevel as never) || undefined,
        recommendedAction: recommendedAction || undefined,
        extractedRequirements: mergedExtracted as Prisma.InputJsonValue,
      },
    });
  }

  if (
    call.leadId &&
    (leadStatus || propertyType || location || budgetMin != null || budgetMax != null)
  ) {
    await prisma.lead.update({
      where: { id: call.leadId },
      data: {
        ...(leadStatus ? { status: leadStatus as never } : {}),
        ...(propertyType ? { propertyType } : {}),
        ...(location ? { preferredLocation: location } : {}),
        ...(budgetMin != null ? { budgetMin } : {}),
        ...(budgetMax != null ? { budgetMax } : {}),
      },
    });
  }

  if (call.campaignId && call.leadId) {
    const campaignLeadStatus =
      nextStatus === CallStatus.COMPLETED
        ? CampaignLeadStatus.COMPLETED
        : nextStatus === CallStatus.MISSED
          ? CampaignLeadStatus.MISSED
          : CampaignLeadStatus.FAILED;

    await prisma.campaignLead.updateMany({
      where: { campaignId: call.campaignId, leadId: call.leadId },
      data: { status: campaignLeadStatus, lastCallId: call.id },
    });

    const remaining = await prisma.campaignLead.count({
      where: {
        campaignId: call.campaignId,
        status: {
          in: [
            CampaignLeadStatus.PENDING,
            CampaignLeadStatus.QUEUED,
            CampaignLeadStatus.CALLING,
          ],
        },
      },
    });
    if (remaining === 0) {
      await prisma.campaign.update({
        where: { id: call.campaignId },
        data: { status: CampaignStatus.COMPLETED, completedAt: new Date() },
      });
    }
  }

  emitCallUpdate(updated);
  emitDashboardRefresh();
  return updated;
}

export async function markCampaignLeadFailed(input: {
  campaignLeadId?: string;
  campaignId?: string;
  leadId?: string;
  error: string;
}) {
  if (input.campaignLeadId) {
    return prisma.campaignLead.update({
      where: { id: input.campaignLeadId },
      data: {
        status: CampaignLeadStatus.FAILED,
        lastError: input.error,
        attempts: { increment: 1 },
      },
    });
  }
  if (input.campaignId && input.leadId) {
    await prisma.campaignLead.updateMany({
      where: { campaignId: input.campaignId, leadId: input.leadId },
      data: {
        status: CampaignLeadStatus.FAILED,
        lastError: input.error,
        attempts: { increment: 1 },
      },
    });
    return { ok: true };
  }
  throw new AppError("campaignLeadId or campaignId+leadId required", 400);
}

async function findLatestCallByPhone(phone: string) {
  const variants = phoneLookupVariants(phone);
  if (!variants.length) return null;

  // Prefer exact match on call.customerPhone, then lead.phone
  const byCallPhone = await prisma.call.findFirst({
    where: { customerPhone: { in: variants } },
    orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
  });
  if (byCallPhone) return byCallPhone;

  const byLeadPhone = await prisma.call.findFirst({
    where: { lead: { phone: { in: variants } } },
    orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
  });
  if (byLeadPhone) return byLeadPhone;

  // Last resort: match on last 10 digits (local format differences)
  const digits = phone.replace(/\D/g, "");
  const tail = digits.slice(-10);
  if (tail.length < 10) return null;

  return prisma.call.findFirst({
    where: {
      OR: [
        { customerPhone: { endsWith: tail } },
        { lead: { phone: { endsWith: tail } } },
      ],
    },
    orderBy: [{ startedAt: "desc" }, { createdAt: "desc" }],
  });
}

function phoneLookupVariants(phone: string): string[] {
  const raw = phone.trim();
  if (!raw) return [];
  const digits = raw.replace(/\D/g, "");
  const withPlus = raw.startsWith("+") ? raw.replace(/\s+/g, "") : `+${digits}`;
  const variants = new Set<string>([raw, withPlus, digits]);

  if (digits.startsWith("92") && digits.length >= 12) {
    variants.add(`+${digits}`);
    variants.add(`0${digits.slice(2)}`);
  } else if (digits.startsWith("0") && digits.length === 11) {
    variants.add(`+92${digits.slice(1)}`);
    variants.add(`92${digits.slice(1)}`);
  }

  return [...variants].filter(Boolean);
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseEnum<T extends Record<string, string>>(
  enumObj: T,
  value: unknown
): T[keyof T] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  const normalized = value.trim().toUpperCase();
  const values = Object.values(enumObj) as string[];
  return values.includes(normalized) ? (normalized as T[keyof T]) : undefined;
}
