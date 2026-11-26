import { useId, useRef, useState } from "react";

const seriesColor = "#6b733a";
const axisColor = "#716b60";
const referenceColor = "#9b3737";

interface PlotPoint {
  label: string;
  tick: string;
  value: number | null;
  detail?: string;
}

interface TimeSeriesPlotProps {
  samples: PlotPoint[];
  label: string;
  title: string;
  description: string;
  axisLabel: string;
  idle: string;
  formatValue: (value: number | null) => string;
  formatTick: (value: number) => string;
  reference?: { value: number; label: string };
  wholeNumberTicks?: boolean;
}

export function TimeSeriesPlot({
  samples,
  label,
  title,
  description,
  axisLabel,
  idle,
  formatValue,
  formatTick,
  reference,
  wholeNumberTicks = false,
}: TimeSeriesPlotProps) {
  const descriptionId = useId();
  const points = useRef<(SVGGElement | null)[]>([]);
  const [active, setActive] = useState(0);
  const [showDetails, setShowDetails] = useState(false);
  const width = 1000;
  const height = 200;
  const left = 80;
  const right = width - 24;
  const top = 24;
  const bottom = height - 34;
  const maximum = Math.max(
    0,
    reference?.value ?? 0,
    ...samples.map(({ value }) => value ?? 0),
  );
  const paddedMaximum = maximum > 0 ? maximum * 1.15 : 1;
  const ceiling = wholeNumberTicks
    ? 4 * Math.ceil(paddedMaximum / 4)
    : paddedMaximum;
  const spacing = (right - left) / Math.max(1, samples.length - 1);
  const x = (index: number) =>
    samples.length === 1 ? (left + right) / 2 : left + index * spacing;
  const y = (value: number) => bottom - (value / ceiling) * (bottom - top);
  const segments: { line: string; first: number; last: number }[] = [];
  let segment: (typeof segments)[number] | null = null;
  for (const [index, { value }] of samples.entries()) {
    if (value === null) {
      segment = null;
    } else if (segment) {
      segment.line += ` L${x(index)},${y(value)}`;
      segment.last = index;
    } else {
      segment = {
        line: `M${x(index)},${y(value)}`,
        first: index,
        last: index,
      };
      segments.push(segment);
    }
  }
  const tickCount = Math.min(6, samples.length);
  const ticks = Array.from({ length: tickCount }, (_, index) =>
    tickCount === 1
      ? 0
      : Math.round((index * (samples.length - 1)) / (tickCount - 1)),
  );
  const selected = samples[active];

  function select(index: number) {
    setActive(index);
    setShowDetails(true);
  }

  return (
    <div>
      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full min-w-[800px]"
          role="group"
          aria-label={label}
          aria-describedby={descriptionId}
        >
          <title>{title}</title>
          <desc id={descriptionId}>{description}</desc>
          <text x={left} y={12} fill={axisColor} fontSize={14}>
            {axisLabel}
          </text>
          {Array.from({ length: 5 }, (_, index) => {
            const value = (ceiling * index) / 4;
            const position = y(value);
            return (
              <g key={index} aria-hidden="true">
                <line
                  x1={left}
                  x2={right}
                  y1={position}
                  y2={position}
                  stroke="#e3e0d8"
                  strokeDasharray="3 5"
                />
                <text
                  x={left - 9}
                  y={position + 4}
                  fill={axisColor}
                  textAnchor="end"
                  fontSize={14}
                >
                  {formatTick(value)}
                </text>
              </g>
            );
          })}
          {ticks.map((index) => (
            <text
              key={index}
              x={x(index)}
              y={height - 10}
              fill={axisColor}
              textAnchor="middle"
              fontSize={14}
              aria-hidden="true"
            >
              {samples[index].tick}
            </text>
          ))}
          {segments.map(({ line, first, last }) => (
            <g key={first} aria-hidden="true">
              <path
                d={`${line} L${x(last)},${bottom} L${x(first)},${bottom} Z`}
                fill={seriesColor}
                fillOpacity={0.1}
              />
              <path
                d={line}
                fill="none"
                stroke={seriesColor}
                strokeWidth={2.5}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          ))}
          {reference && (
            <g aria-hidden="true">
              <line
                x1={left}
                x2={right}
                y1={y(reference.value)}
                y2={y(reference.value)}
                stroke={referenceColor}
                strokeDasharray="5 4"
              />
              <text
                x={right}
                y={y(reference.value) - 6}
                fill={referenceColor}
                textAnchor="end"
                fontSize={14}
              >
                {reference.label}
              </text>
            </g>
          )}
          {showDetails && selected && (
            <line
              x1={x(active)}
              x2={x(active)}
              y1={top}
              y2={bottom}
              stroke="#b7a69b"
              strokeDasharray="3 4"
              aria-hidden="true"
            />
          )}
          {samples.map(({ label, value, detail }, index) => {
            const position = y(value ?? 0);
            const isSelected = showDetails && index === active;
            return (
              <g
                key={label}
                ref={(element) => {
                  points.current[index] = element;
                }}
                role="button"
                tabIndex={index === active ? 0 : -1}
                aria-label={`${label}: ${formatValue(value)}.${detail ? ` ${detail}.` : ""}`}
                aria-pressed={isSelected}
                className="cursor-pointer"
                onFocus={() => select(index)}
                onMouseEnter={() => select(index)}
                onClick={() => select(index)}
                onKeyDown={(event) => {
                  const next =
                    event.key === "ArrowLeft"
                      ? Math.max(0, index - 1)
                      : event.key === "ArrowRight"
                        ? Math.min(samples.length - 1, index + 1)
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? samples.length - 1
                            : null;
                  if (next !== null) {
                    event.preventDefault();
                    points.current[next]?.focus();
                  } else if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    select(index);
                  }
                }}
              >
                {spacing < 24 ? (
                  <rect
                    x={x(index) - spacing / 2}
                    y={position - 12}
                    width={spacing}
                    height={24}
                    fill="transparent"
                  />
                ) : (
                  <circle cx={x(index)} cy={position} r={12} fill="transparent" />
                )}
                {(isSelected || spacing >= 12) && (
                  <circle
                    cx={x(index)}
                    cy={position}
                    r={isSelected ? 5 : 3}
                    fill={isSelected && value !== null ? seriesColor : "white"}
                    stroke={value === null ? axisColor : seriesColor}
                    strokeWidth={1.5}
                    strokeDasharray={value === null ? "2 2" : undefined}
                    pointerEvents="none"
                  />
                )}
              </g>
            );
          })}
        </svg>
      </div>
      <p className="flex h-12 items-center text-sm text-gray-600" role="status">
        {showDetails && selected ? (
          <span>
            <strong>{selected.label}</strong> · {formatValue(selected.value)}
            {selected.detail && ` · ${selected.detail}`}
          </span>
        ) : (
          idle
        )}
      </p>
    </div>
  );
}
