"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Textarea } from "@/components/ui/textarea";
import { getConfig } from "@/lib/config";
import { submitFeedback, type FeedbackRequest } from "@/lib/langfuse";
import { getStorageMode } from "@/lib/storage-config";
import { cn } from "@/lib/utils";
import { DISLIKE_REASONS } from "@/types/agent-suggestion";
import { Loader2, ThumbsDown, ThumbsUp } from "lucide-react";
import { type MouseEvent, useId, useRef, useState } from "react";

export type FeedbackType = "like" | "dislike" | null;

export interface Feedback {
  type: FeedbackType;
  reason?: string;
  additionalFeedback?: string;
  submitted?: boolean;
  showFeedbackOptions?: boolean;
}

interface FeedbackButtonProps {
  messageId: string;
  /** Optional trace ID for Langfuse feedback tracking. Falls back to messageId if not provided. */
  traceId?: string;
  /** Optional conversation ID for context */
  conversationId?: string;
  feedback?: Feedback;
  onFeedbackChange?: (feedback: Feedback) => void;
  onFeedbackSubmit?: (feedback: Feedback) => void;
  disabled?: boolean;
}

const LIKE_REASONS = ["Very Helpful", "Accurate", "Simplified My Task", "Other"];
const MAX_CORRECTION_LENGTH = 3000;
const SUBMIT_ERROR = "Could not submit feedback. Please try again.";

type Rating = Pick<FeedbackRequest, "feedbackType" | "reason" | "additionalFeedback" | "correctionText">;

function RatingReasons({
  reasons,
  selected,
  disabled,
  onSelect,
}: {
  reasons: string[];
  selected?: string;
  disabled: boolean;
  onSelect: (reason: string) => void;
}) {
  return (
    <div role="group" aria-label="Feedback reason" className="flex flex-wrap gap-1.5">
      {reasons.map((reason) => (
        <button
          type="button"
          key={reason}
          aria-pressed={selected === reason}
          disabled={disabled}
          onClick={() => onSelect(reason)}
          className={cn(
            "rounded-full px-3 py-1 text-xs font-medium transition-all disabled:opacity-50",
            selected === reason
              ? "bg-primary text-primary-foreground"
              : "bg-muted text-muted-foreground hover:bg-muted/80",
          )}
        >
          {reason}
        </button>
      ))}
    </div>
  );
}

export function FeedbackButton({
  messageId,
  traceId,
  conversationId,
  feedback,
  onFeedbackChange,
  onFeedbackSubmit,
  disabled = false,
}: FeedbackButtonProps) {
  const [positiveOpen, setPositiveOpen] = useState(false);
  const [negativeOpen, setNegativeOpen] = useState(false);
  const [positiveComment, setPositiveComment] = useState("");
  const [negativeReason, setNegativeReason] = useState("");
  const [correction, setCorrection] = useState("");
  const [correctionNeedsRetry, setCorrectionNeedsRetry] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const submittingRef = useRef(false);
  const negativeTriggerRef = useRef<HTMLButtonElement>(null);
  const negativeTitleRef = useRef<HTMLHeadingElement>(null);
  const negativeTitleId = useId();
  const correctionId = useId();
  const disclosureId = useId();

  const isLiked = feedback?.type === "like";
  const isDisliked = feedback?.type === "dislike";
  const inputsDisabled = disabled || isSubmitting;
  const correctionText = correction.trim();
  const canRouteCorrection = getStorageMode() === "mongodb";

  const handlePositiveClick = (event: MouseEvent) => {
    event.stopPropagation();
    if (disabled || submittingRef.current) return;
    setNegativeOpen(false);
    setPositiveOpen(!isLiked);
    setPositiveComment("");
    setSubmitError("");
    setConfirmation("");
    onFeedbackChange?.({
      type: isLiked ? null : "like",
      showFeedbackOptions: !isLiked,
      submitted: false,
    });
  };

  const handleNegativeOpenChange = (open: boolean) => {
    if (submittingRef.current) return;
    if (open && disabled) return;
    if (open && isDisliked && !correctionNeedsRetry) {
      setConfirmation("");
      onFeedbackChange?.({ type: null, submitted: false, showFeedbackOptions: false });
      return;
    }
    setNegativeOpen(open);
    setSubmitError("");
  };

  const submitRating = async (rating: Rating) => {
    if (disabled || submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setSubmitError("");
    try {
      const result = await submitFeedback({ traceId: traceId || messageId, messageId, conversationId, ...rating });
      if (!result.success) throw new Error(result.message || SUBMIT_ERROR);

      const finalFeedback: Feedback = {
        type: rating.feedbackType,
        reason: rating.reason,
        additionalFeedback: rating.additionalFeedback,
        submitted: true,
        showFeedbackOptions: false,
      };
      onFeedbackChange?.(finalFeedback);
      await onFeedbackSubmit?.(finalFeedback);

      if (rating.feedbackType === "dislike") {
        if (rating.correctionText && result.suggestionQueued !== true && result.suggestionRetryable !== false) {
          setCorrectionNeedsRetry(true);
          setConfirmation("Feedback saved. The correction couldn’t be queued for review.");
          return;
        }
        setConfirmation(!rating.correctionText
          ? "Feedback saved."
          : result.suggestionQueued
            ? "Feedback sent. We’ll draft a suggestion for the agent owner."
            : "Feedback saved. No new suggestion was queued for this reply.");
        setCorrectionNeedsRetry(false);
        setCorrection("");
        setNegativeReason("");
        setNegativeOpen(false);
        requestAnimationFrame(() => negativeTriggerRef.current?.focus());
      } else {
        setPositiveComment("");
        setPositiveOpen(false);
      }
    } catch (error) {
      setSubmitError(error instanceof Error ? error.message : SUBMIT_ERROR);
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  return (
    <div className="flex min-w-0 items-center gap-1">
      <Dialog open={positiveOpen} onOpenChange={setPositiveOpen}>
        <Button
          variant="ghost"
          size="icon"
          className={cn(
            "h-7 w-7 hover:bg-muted",
            isLiked
              ? "text-green-500 hover:text-green-600"
              : "text-muted-foreground hover:text-foreground",
          )}
          disabled={inputsDisabled}
          onClick={handlePositiveClick}
          aria-pressed={isLiked}
          title="Helpful"
        >
          <ThumbsUp className={cn("h-3.5 w-3.5", isLiked && "fill-current")} />
        </Button>

        <DialogContent className="max-w-xs overflow-hidden p-5">
          <DialogTitle className="sr-only">Positive Feedback</DialogTitle>
          <div className="space-y-3">
            <p className="text-xs text-muted-foreground">What did you like?</p>
            <RatingReasons
              reasons={LIKE_REASONS}
              selected={feedback?.reason}
              disabled={inputsDisabled}
              onSelect={(reason) => {
                onFeedbackChange?.({ ...feedback, type: "like", reason, showFeedbackOptions: true });
                if (reason !== "Other") setPositiveComment("");
              }}
            />
            {feedback?.reason === "Other" && (
              <Textarea
                value={positiveComment}
                onChange={(event) => setPositiveComment(event.target.value)}
                placeholder="Provide additional feedback"
                disabled={inputsDisabled}
              />
            )}
            <DialogDescription className="text-center text-[10px]">
              Feedback is shared with the {getConfig("appName")} team to help improve the experience.
            </DialogDescription>
            {submitError && <p role="alert" className="text-xs text-destructive">{submitError}</p>}
            <Button
              size="sm"
              onClick={() => {
                if (!feedback?.reason || feedback.submitted) return;
                void submitRating({
                  feedbackType: "like",
                  reason: feedback.reason,
                  additionalFeedback: feedback.reason === "Other" ? positiveComment : undefined,
                });
              }}
              disabled={!feedback?.reason || inputsDisabled}
              className="w-full gap-2"
            >
              {isSubmitting && <Loader2 className="h-3 w-3 animate-spin" />}
              Submit Feedback
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Popover open={negativeOpen} onOpenChange={handleNegativeOpenChange}>
        <PopoverTrigger asChild>
          <Button
            ref={negativeTriggerRef}
            variant="ghost"
            size="icon"
            className={cn(
              "h-7 w-7 hover:bg-muted",
              isDisliked || negativeOpen
                ? "text-red-500 hover:text-red-600"
                : "text-muted-foreground hover:text-foreground",
            )}
            disabled={inputsDisabled}
            aria-expanded={negativeOpen}
            aria-haspopup="dialog"
            aria-pressed={isDisliked}
            title="Not helpful"
          >
            <ThumbsDown className={cn("h-3.5 w-3.5", (isDisliked || negativeOpen) && "fill-current")} />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          className="w-80 max-w-[calc(100vw-1rem)] p-3"
          onOpenAutoFocus={() => negativeTitleRef.current?.focus()}
        >
          <div role="dialog" aria-labelledby={negativeTitleId}>
            <form
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (!negativeReason && !correctionText) return;
                void submitRating({
                  feedbackType: "dislike",
                  reason: negativeReason || "Other",
                  additionalFeedback: canRouteCorrection ? undefined : correctionText || undefined,
                  ...(canRouteCorrection && correctionText && { correctionText }),
                });
              }}
            >
              <h2 id={negativeTitleId} ref={negativeTitleRef} tabIndex={-1} className="text-sm font-medium focus:outline-none">
                What went wrong?
              </h2>
              <RatingReasons
                reasons={DISLIKE_REASONS}
                selected={negativeReason}
                disabled={inputsDisabled}
                onSelect={(reason) => setNegativeReason(negativeReason === reason ? "" : reason)}
              />
              <div className="space-y-1.5">
                <label htmlFor={correctionId} className="text-xs font-medium">What should be corrected? (optional)</label>
                <Textarea
                  id={correctionId}
                  aria-describedby={disclosureId}
                  value={correction}
                  onChange={(event) => setCorrection(event.target.value)}
                  maxLength={MAX_CORRECTION_LENGTH}
                  disabled={inputsDisabled}
                />
                <p id={disclosureId} className="text-xs text-muted-foreground">
                  {canRouteCorrection
                    ? "A written correction goes to the agent owner for private review."
                    : `Written feedback is shared with the ${getConfig("appName")} team.`}
                </p>
              </div>
              {submitError && <p role="alert" className="text-xs text-destructive">{submitError}</p>}
              <Button
                type="submit"
                size="sm"
                disabled={inputsDisabled || (!negativeReason && !correctionText)}
                className="w-full gap-2"
              >
                {isSubmitting && <Loader2 className="h-3 w-3 animate-spin" />}
                {correctionNeedsRetry && correctionText ? "Retry correction" : "Submit Feedback"}
              </Button>
            </form>
          </div>
        </PopoverContent>
      </Popover>
      {confirmation && (
        <span role="status" className="text-xs text-muted-foreground">{confirmation}</span>
      )}
    </div>
  );
}
