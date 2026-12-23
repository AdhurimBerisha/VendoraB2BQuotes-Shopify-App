import { logger } from "../lib/logger.server";
import db from "../db.server";
import { ConflictError, ForbiddenError, NotFoundError, UserError } from "../lib/errors";
import type { StaffActor } from "./actor";
import {
  type ApprovalReason,
  type ApprovalRules,
  approvalReasons,
  approvalRulesSchema,
  isOwnerReason,
  mayDecide,
  parseRules,
  rulesFor,
} from "./approval";
import { getBoss } from "../jobs/queue.server";
import { audit } from "./audit.server";
import { notify } from "./notify.server";
import { can, requirePermission } from "./permissions";
import { BLOCKING, type LineProblem, discountPctOf, marginOf, worstChoice } from "./pricing";
import { transition } from "./quote.server";
import { refreshPrices } from "./version.server";

const hasBlockingProblem = (problems: unknown) =>
  Array.isArray(problems) && problems.some((problem) => BLOCKING.includes(problem as LineProblem));

// M11.1: a quote that breaks only owner-level rules skips the manager step.
const firstLevel = (reasons: ApprovalReason[]) => (reasons.some((reason) => !isOwnerReason(reason)) ? 1 : 2);

// DRAFT → lock the version → APPROVED (no rule hit) or PENDING_APPROVAL with an Approval row
// (level 1, or level 2 when only owner rules were hit; M11.1).
const submitQuote = async (actor: StaffActor, quoteId: string) => {
  requirePermission(actor, "quote.submit");
  await refreshPrices(actor, quoteId); // throws quote.errors.pricesChanged if catalog prices moved
  await getBoss(); // "quote.approved" queues a Flow trigger inside the transaction (see enqueue)

  const result = await db.$transaction(async (tx) => {
    // Lock the quote row first (M4.4): a save in flight finishes before we read its lines, and a
    // save sent later from an already-open page gets changedByOther instead of editing a locked version.
    await tx.quote.updateMany({ where: { id: quoteId, shop: actor.shop }, data: { lockVersion: { increment: 1 } } });
    const quote = await tx.quote.findFirst({
      where: { id: quoteId, shop: actor.shop },
      include: { currentVersion: { include: { lines: true } } },
    });
    const version = quote?.currentVersion;
    if (!quote || !version) throw new NotFoundError();
    if (version.lines.length === 0) throw new UserError("quote.errors.noLines");
    if (version.lines.some((line) => hasBlockingProblem(line.problems))) {
      throw new UserError("quote.errors.blockingProblems");
    }

    const [shop, member] = await Promise.all([
      tx.shop.findUniqueOrThrow({ where: { id: actor.shop } }),
      actor.userId === null
        ? null
        : tx.staffMember.findUnique({
            where: { shop_shopifyUserId: { shop: actor.shop, shopifyUserId: actor.userId } },
            select: { maxDiscountPct: true },
          }),
    ]);
    // M11.1: the submitter's own discount limit, if they have one, replaces the shop's.
    const memberLimit = member?.maxDiscountPct == null ? null : member.maxDiscountPct.toNumber();
    // M12.4: with optional or alternative lines the stored totals are only the default choice, so the
    // rules check the worst choice the buyer could make (highest discount and total, lowest margin).
    const worst = version.lines.some((line) => line.choice !== null)
      ? worstChoice(version.lines, version.quoteDiscountPct, quote.currencyCode)
      : {
          effectiveDiscountPct: discountPctOf(version.listTotal, version.discountTotal),
          total: version.total,
          marginPct: marginOf(version.lines, version.subtotal, version.total).marginPct,
        };
    // Costs are in the shop's currency, so only a quote in that currency has a margin (M10.2).
    const margin = quote.currencyCode === shop.currencyCode ? worst.marginPct : null;
    const reasons = approvalReasons(
      { effectiveDiscountPct: worst.effectiveDiscountPct, total: worst.total },
      rulesFor(parseRules(shop.approvalRules), memberLimit),
      quote.currencyCode,
      margin,
    );

    // The status change is the atomic step: of two submits at once, only one gets past it.
    const needsApproval = reasons.length > 0;
    await transition(tx, actor.shop, quoteId, "submit", needsApproval ? "PENDING_APPROVAL" : "APPROVED");
    await tx.quoteVersion.update({ where: { id: version.id }, data: { lockedAt: new Date() } });
    // A buyer-made quote (storefront, Request again, Flow) has no rep; whoever submits it becomes
    // its rep, so its emails (approved, viewed, ordered, follow-ups) reach someone.
    if (quote.assignedToUserId === null && actor.userId !== null) {
      await tx.quote.update({ where: { id: quoteId }, data: { assignedToUserId: actor.userId } });
      await audit(tx, actor, quoteId, "quote.assigned", { userId: actor.userId.toString(), name: actor.name });
    }
    if (needsApproval) {
      const level = firstLevel(reasons);
      await tx.approval.create({ data: { versionId: version.id, reasons, requestedBy: actor.userId, level } });
      await audit(tx, actor, quoteId, "quote.submitted", { version: version.versionNumber, reasons, level });
    } else {
      await audit(tx, actor, quoteId, "quote.approved", { version: version.versionNumber, auto: true });
    }
    if (needsApproval) {
      // In the transaction: a pending quote whose approvers were never told would just wait.
      const audience = firstLevel(reasons) === 1 ? "managers" : "owners";
      await notify(tx, actor.shop, "approvalNeeded", { kind: audience, except: actor.userId }, { quoteId, actor: actor.name, reasons });
    }
    return { needsApproval, reasons };
  });
  logger.info({ shop: actor.shop, quoteId, ...result }, "quote submitted");
  return result;
};

// PENDING_APPROVAL → APPROVED, or → DRAFT on reject (comment required). M11.1: approving level 1 of
// a quote that also broke owner rules opens the level-2 approval instead (status stays PENDING_APPROVAL).
const decide = async (
  actor: StaffActor,
  quoteId: string,
  decision: "APPROVED" | "REJECTED",
  comment?: string,
) => {
  requirePermission(actor, "quote.approve");
  const trimmed = comment?.trim() || null;
  if (decision === "REJECTED" && !trimmed) throw new UserError("approval.errors.commentRequired");
  await getBoss(); // "quote.approved" queues a Flow trigger inside the transaction (see enqueue)

  const outcome = await db.$transaction(async (tx) => {
    const quote = await tx.quote.findFirst({ where: { id: quoteId, shop: actor.shop } });
    if (!quote?.currentVersionId) throw new NotFoundError();
    // A quote cancelled or expired while waiting keeps its open Approval row; an escalation changes no
    // status, so without this it would still open the owner step and email the owners.
    if (quote.status !== "PENDING_APPROVAL") throw new ConflictError("approval.errors.nothingPending");
    const approval = await tx.approval.findFirst({
      where: { versionId: quote.currentVersionId, decision: null },
      orderBy: { createdAt: "desc" },
    });
    if (!approval) throw new ConflictError("approval.errors.nothingPending");
    const shop = await tx.shop.findUniqueOrThrow({ where: { id: actor.shop } });
    const check = mayDecide(approval, {
      userId: actor.userId,
      canApprove: can(actor, "quote.approve"),
      canApproveOwner: can(actor, "quote.approve.owner"),
      requireDifferentApprover: parseRules(shop.approvalRules).requireDifferentApprover,
    });
    if (check === "forbidden") throw new ForbiddenError("approval.errors.ownerLevel");
    if (check === "self") {
      const ownRequest = approval.requestedBy === actor.userId;
      throw new ForbiddenError(ownRequest ? "approval.errors.selfApproval" : "approval.errors.secondApprover");
    }

    // Deciding the row is the atomic step (an escalation changes no status): of two decisions at once,
    // only one gets past it.
    const decided = await tx.approval.updateMany({
      where: { id: approval.id, decision: null },
      data: { decision, decidedBy: actor.userId, comment: trimmed, decidedAt: new Date() },
    });
    if (decided.count === 0) throw new ConflictError("approval.errors.nothingPending");

    const ownerReasons = approval.level === 1 ? (approval.reasons as ApprovalReason[]).filter(isOwnerReason) : [];
    const escalate = decision === "APPROVED" && ownerReasons.length > 0;
    if (escalate) {
      await tx.approval.create({
        data: {
          versionId: quote.currentVersionId,
          reasons: ownerReasons,
          requestedBy: approval.requestedBy,
          previousApprover: actor.userId,
          level: 2,
        },
      });
      await audit(tx, actor, quoteId, "quote.escalated", { comment: trimmed, reasons: ownerReasons });
    } else if (decision === "APPROVED") {
      await transition(tx, actor.shop, quoteId, "approve", "APPROVED");
      await audit(tx, actor, quoteId, "quote.approved", { comment: trimmed });
    } else {
      // Rejected: back to DRAFT, and the same version unlocks for editing. It was never
      // approved or sent; approved or sent versions are never unlocked.
      await transition(tx, actor.shop, quoteId, "reject", "DRAFT");
      await tx.quoteVersion.update({ where: { id: quote.currentVersionId }, data: { lockedAt: null } });
      await audit(tx, actor, quoteId, "quote.rejected", { comment: trimmed });
    }
    if (escalate) {
      await notify(tx, actor.shop, "approvalNeeded", { kind: "owners", except: approval.requestedBy }, {
        quoteId,
        actor: actor.name,
        reasons: ownerReasons,
      });
    } else {
      await notify(tx, actor.shop, decision === "APPROVED" ? "approved" : "rejected", { kind: "user", userId: approval.requestedBy }, {
        quoteId,
        actor: actor.name,
        comment: trimmed ?? undefined,
      });
    }
    return { level: approval.level, escalated: escalate };
  });
  logger.info({ shop: actor.shop, quoteId, decision, level: outcome.level, escalated: outcome.escalated }, "approval decided");
};

// Settings → Approval rules.
const saveApprovalRules = async (actor: StaffActor, input: ApprovalRules) => {
  requirePermission(actor, "settings.manage");
  const rules = approvalRulesSchema.parse(input);
  await db.$transaction(async (tx) => {
    await tx.shop.update({ where: { id: actor.shop }, data: { approvalRules: rules } });
    await audit(tx, actor, null, "settings.approval_rules_changed", rules);
  });
};

export { decide, saveApprovalRules, submitQuote };
