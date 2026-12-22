const TONES = {
  good: "border-rasta-green text-rasta-green",
  warn: "border-rasta-gold text-ink",
  bad: "border-error text-error",
};

/** The outcome message shown at the top of a page after a form is submitted. */
export default function Banner({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone: keyof typeof TONES;
}) {
  return <div className={`border-2 ${TONES[tone]} bg-paper px-4 py-3 font-body mb-6`}>{children}</div>;
}
