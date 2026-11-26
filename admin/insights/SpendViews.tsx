import { useId } from "react";
import type { CostSummary } from "../pricing/contracts";
import { estimatedUsd } from "./format";
import type { DailySpendReport } from "./spend";
import { TimeSeriesPlot } from "./TimeSeriesPlot";

const dateFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
});

function activityCount(cost: CostSummary): number {
  return (
    cost.pricedModelCalls +
    cost.unpricedModelCalls +
    cost.pricedVoiceSessions +
    cost.unpricedVoiceSessions +
    cost.pricedImageAttempts +
    cost.unpricedImageAttempts
  );
}

function unpricedCount(cost: CostSummary): number {
  return (
    cost.unpricedModelCalls +
    cost.unpricedVoiceSessions +
    cost.unpricedImageAttempts
  );
}

function recordedSpend(cost: CostSummary): number | null {
  return activityCount(cost) === 0 ? 0 : cost.totalUsd;
}

function spendDetails(cost: CostSummary): string {
  if (activityCount(cost) === 0) return "No recorded activity";
  if (cost.totalUsd === null) return "Unpriced activity only";
  if (unpricedCount(cost) > 0)
    return "Partial estimate; unpriced activity excluded";
  return "Recorded estimate";
}

function SpendPlot({ report }: { report: DailySpendReport }) {
  return (
    <TimeSeriesPlot
      samples={report.days.map(({ day, cost }) => ({
        label: day,
        tick: dateFormat.format(new Date(`${day}T00:00:00Z`)),
        value: recordedSpend(cost),
        detail: spendDetails(cost),
      }))}
      label="Daily spend chart"
      title="Daily spend in USD"
      description="Estimated daily spend for the selected UTC date range. Days with no recorded activity show zero. Unpriced-only days are gaps. Use the left and right arrow keys, Home or End to move between days."
      axisLabel="Spend (USD)"
      idle="Hover or select a day to see its spend."
      formatValue={(amount) => estimatedUsd(amount, "cents")}
      formatTick={(amount) => estimatedUsd(amount, "cents").replace("USD ", "$")}
    />
  );
}

export function DailySpend({
  report,
  page,
}: {
  report: DailySpendReport;
  page: number;
}) {
  const rangeId = useId();
  const partial = unpricedCount(report.cost) > 0;
  const totals: [string, number | null, number][] = [
    [
      "Model calls",
      report.cost.modelUsd,
      report.cost.pricedModelCalls + report.cost.unpricedModelCalls,
    ],
    [
      "Voice",
      report.cost.voiceUsd,
      report.cost.pricedVoiceSessions + report.cost.unpricedVoiceSessions,
    ],
    [
      "Images",
      report.cost.imageUsd,
      report.cost.pricedImageAttempts + report.cost.unpricedImageAttempts,
    ],
  ];

  return (
    <s-section heading="Daily spend">
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <p className="text-sm text-gray-600">
            USD · {report.from} to {report.to}
          </p>
          <dl className="flex flex-wrap gap-x-6 gap-y-3">
            <div>
              <dt className="text-xs text-gray-600">Total spend</dt>
              <dd className="mt-1 font-semibold">
                {estimatedUsd(recordedSpend(report.cost), "cents")}
              </dd>
            </div>
            {totals
              .filter(([, , count]) => count > 0)
              .map(([label, value]) => (
                <div key={label}>
                  <dt className="text-xs text-gray-600">{label}</dt>
                  <dd className="mt-1 font-semibold">
                    {estimatedUsd(value, "cents")}
                  </dd>
                </div>
              ))}
          </dl>
        </div>
        <form
          method="get"
          key={`range:${report.from}/${report.to}`}
          className="flex flex-wrap items-end gap-3"
        >
          {page > 1 && <input type="hidden" name="page" value={page} />}
          <div>
            <label htmlFor={`${rangeId}-from`} className="mb-1 block text-sm">
              From (UTC)
            </label>
            <input
              type="date"
              id={`${rangeId}-from`}
              name="from"
              required
              defaultValue={report.from}
              className="rounded border border-gray-300 bg-white px-3 py-2"
            />
          </div>
          <div>
            <label htmlFor={`${rangeId}-to`} className="mb-1 block text-sm">
              To (UTC)
            </label>
            <input
              type="date"
              id={`${rangeId}-to`}
              name="to"
              required
              defaultValue={report.to}
              className="rounded border border-gray-300 bg-white px-3 py-2"
            />
          </div>
          <button
            type="submit"
            className="rounded border border-gray-300 bg-white px-4 py-2 font-medium"
          >
            Apply range
          </button>
        </form>
        <p className="text-sm text-gray-600">
          Dates are inclusive, in UTC. Defaults to the last 30 days; select up
          to 366 days.
        </p>
        <SpendPlot report={report} key={`plot:${report.from}/${report.to}`} />
        {activityCount(report.cost) === 0 && (
          <p>No recorded activity in this range.</p>
        )}
        <p className="text-sm text-gray-600">
          {partial &&
            `${report.cost.totalUsd === null ? "Estimate unavailable." : "Partial estimate."} Unpriced activity is excluded from totals; unpriced-only days are gaps. `}
          USD list-price estimates use recorded usage and the rate at the start
          of each request. They are not invoices.
          {report.cost.estimatedImageAttempts > 0 &&
            " Some image attempts use a no-cache-discount estimate."}
        </p>
      </div>
    </s-section>
  );
}
