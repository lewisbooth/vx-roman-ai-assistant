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
  const { counts, limit, start, windowMs } = report;
  const total = counts.reduce((sum, count) => sum + count, 0);
  const peak = Math.max(...counts);
  const minutes = windowMs / 60_000;

  return (
    <s-section heading="New chats · past 24 hours">
      <s-stack gap="base">
        <s-paragraph>
          {chatCount(total)} · Peak {recordedNumber(peak)} per {minutes} min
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
          description={`New chats in consecutive ${minutes}-minute UTC intervals. The dashed line marks the quota of ${limit} chats per interval. Use the left and right arrow keys, Home or End to move between intervals.`}
          axisLabel={`New chats per ${minutes} min`}
          idle="Hover or select an interval to see how many chats started."
          formatValue={(value) => chatCount(value ?? 0)}
          formatTick={recordedNumber}
          reference={{
            value: limit,
            label: `Limit · ${limit} per ${minutes} min`,
          }}
          wholeNumberTicks
        />
        <s-paragraph color="subdued">
          The chart uses UTC intervals. The quota window starts with a request,
          so its boundaries can differ from the chart.
        </s-paragraph>
      </s-stack>
    </s-section>
  );
}
