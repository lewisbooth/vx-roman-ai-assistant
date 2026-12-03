import type { ChatVolumeReport } from "./chat-volume.server";
import { recordedNumber } from "./format";
import { TimeSeriesPlot } from "./TimeSeriesPlot";

const timeFormat = new Intl.DateTimeFormat("en-GB", {
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});
const intervalFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "UTC",
});

function chatCount(count: number) {
  return `${recordedNumber(count)} new ${count === 1 ? "chat" : "chats"}`;
}

export function ChatVolumeView({ report }: { report: ChatVolumeReport }) {
  const { counts, start, windowMs } = report;
  const total = counts.reduce((sum, count) => sum + count, 0);
  const peak = Math.max(...counts);

  return (
    <s-section heading="New chats · past 24 hours">
      <s-stack gap="base">
        <s-paragraph>
          {chatCount(total)} in this store · Peak {recordedNumber(peak)} per hour
        </s-paragraph>
        <TimeSeriesPlot
          samples={counts.map((value, index) => {
            const from = start + index * windowMs;
            return {
              value,
              tick: timeFormat.format(from),
              label: `${intervalFormat.formatRange(from, from + windowMs)} UTC`,
            };
          })}
          label="New chats chart"
          title="New chats in the past 24 hours"
          description="Chats started in this store in consecutive one-hour UTC intervals ending at the latest refresh. Use the left and right arrow keys, Home or End to move between intervals."
          axisLabel="New chats per hour"
          idle="Hover or select an interval to see how many chats started."
          formatValue={(value) => chatCount(value ?? 0)}
          formatTick={recordedNumber}
          wholeNumberTicks
        />
      </s-stack>
    </s-section>
  );
}
