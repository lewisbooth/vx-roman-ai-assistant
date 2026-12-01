import { ROMAN_LOGO_ALT } from "../brand-logo";

const tiles = [
  {
    title: "Measure windows",
    description: "Get it right every time",
    image: "roman-tile-measure-line.png",
    width: 178,
    colour: "roman-tile-measure-colour.png",
    starter: "Help me measure my windows for blinds.",
  },
  {
    title: "Visualize in room",
    description: "Upload a photo",
    image: "roman-tile-visualize.png",
    width: 76,
    starter:
      "I'd like to visualize blinds in my room.",
  },
  {
    title: "Find your style",
    description: "Upload a mood board",
    image: "roman-tile-style.png",
    width: 100,
    starter: "Help me find blinds that suit my room and style. I'd like to share a room photo or mood board for inspiration.",
  },
  {
    title: "Explore No-Drill",
    description: "Easy fitting, no stress",
    image: "roman-tile-no-drill.png",
    width: 86,
    starter: "Help me find no-drill blinds for my home.",
  },
] as const;

export function Welcome({
  logoUrl,
  busy,
  onStart,
  onVisualize,
}: {
  logoUrl: string;
  busy: boolean;
  onStart: (message: string) => void;
  onVisualize?: () => void;
}) {
  const assetUrl = (name: string) =>
    new URL(name, new URL(logoUrl, window.location.href)).href;

  return (
    <section className="roman-welcome" aria-labelledby="roman-welcome-title">
      <img
        src={logoUrl}
        alt={ROMAN_LOGO_ALT}
        width={121}
        height={50}
        className="roman-welcome-logo"
      />
      <h1 id="roman-welcome-title" className="roman-welcome-title">
        A brighter home <em>starts</em> with a conversation.
      </h1>
      <div className="roman-welcome-tiles">
        {tiles.map((tile) => (
          <button
            key={tile.title}
            type="button"
            disabled={busy || (tile.title === "Visualize in room" && !onVisualize)}
            className="roman-welcome-tile"
            onClick={() => tile.title === "Visualize in room" ? onVisualize?.() : onStart(tile.starter)}
          >
            <span className="roman-tile-art" aria-hidden="true">
              <img
                src={assetUrl(tile.image)}
                alt=""
                width={tile.width}
                height={100}
                className="roman-tile-image"
              />
              {"colour" in tile && (
                <img
                  src={assetUrl(tile.colour)}
                  alt=""
                  width={178}
                  height={100}
                  className="roman-tile-image roman-tile-colour"
                />
              )}
            </span>
            <span className="roman-tile-title">{tile.title}</span>
            <span className="roman-tile-description">{tile.description}</span>
          </button>
        ))}
      </div>
      <p className="roman-welcome-privacy">
        By using Roman, you agree to the terms in our{" "}
        <a href="/pages/privacy-policy" target="_blank" rel="noopener noreferrer">
          Privacy Policy
        </a>
        .
      </p>
    </section>
  );
}
