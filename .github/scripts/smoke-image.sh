#!/usr/bin/env bash
set -euo pipefail

# Supply only newly created, empty SQL and Azurite fixtures on a private Docker network.
: "${SERVICE_NETWORK:?Missing test service network}"
: "${SQL_CONTAINER:?Missing disposable SQL container}"
: "${AZURITE_CONTAINER:?Missing disposable Azurite container}"
image=${1:?Missing test image}
test "$(docker image inspect "$image" --format '{{.Config.User}}')" = node
test "$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')" = "$GITHUB_SHA"

# Exercise Sharp's native musl binding in the pruned serving image.
docker run --rm --network none "$image" node --input-type=module -e '
  import assert from "node:assert/strict";
  import sharp from "sharp";
  const jpeg = await sharp({ create: { width: 2, height: 1, channels: 3, background: "white" } }).jpeg().toBuffer();
  const { info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, 2);
  assert.equal(info.height, 1);
'

docker run --rm --network "$SERVICE_NETWORK" -e ROMAN_LOCAL_SQL=1 -e 'MSSQL_SA_PASSWORD=RomanCi2026Local!' \
  "$image" node dev/docker-start.mjs migrate

sqlcmd=(/opt/mssql-tools18/bin/sqlcmd -S localhost -C -b)
admin_sql=(docker exec -i -e 'SQLCMDPASSWORD=RomanCi2026Local!' "$SQL_CONTAINER" "${sqlcmd[@]}" -U sa)
"${admin_sql[@]}" -d master -Q "CREATE LOGIN [roman_ci_runtime] WITH PASSWORD = 'RomanCi2026Runtime!'"
"${admin_sql[@]}" -d Roman < dev/sql-runtime-role.sql
"${admin_sql[@]}" -d Roman -Q "CREATE USER [roman_ci_runtime] FOR LOGIN [roman_ci_runtime]; ALTER ROLE [roman_runtime] ADD MEMBER [roman_ci_runtime]"
docker exec -e 'SQLCMDPASSWORD=RomanCi2026Runtime!' "$SQL_CONTAINER" "${sqlcmd[@]}" -d Roman -U roman_ci_runtime \
  -Q "IF HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE') <> 0 OR HAS_PERMS_BY_NAME('dbo._prisma_migrations', 'OBJECT', 'UPDATE') <> 0 THROW 51000, 'Serving identity can modify schema or migration history', 1;"

# A numeric endpoint selects Azurite's path-style URLs independently of its hostname mode.
blob_address=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$AZURITE_CONTAINER")
fixture=(
  --network "$SERVICE_NETWORK"
  -e 'DATABASE_URL=sqlserver://sql:1433;database=Roman;user=roman_ci_runtime;password=RomanCi2026Runtime!;encrypt=true;trustServerCertificate=true;schema=dbo;connectionLimit=4;'
  -e ROMAN_LOCAL_BLOB=1
  -e "ROMAN_BLOB_CONNECTION_STRING=DefaultEndpointsProtocol=http;AccountName=romanci;AccountKey=cm9tYW4tY2ktZW11bGF0b3Itb25seQ==;BlobEndpoint=http://$blob_address:10000/romanci;"
  -e ROMAN_BLOB_CONTAINER=roman-media
  -e SHOPIFY_APP_URL=https://roman-ci.example.invalid
  -e SHOPIFY_API_KEY=roman-ci
  -e SHOPIFY_API_SECRET=roman-ci-only
  -e SCOPES=write_app_proxy
)
container=$(docker run -d "${fixture[@]}" -p 127.0.0.1::3000 "$image")
trap 'docker rm -f "$container" >/dev/null' EXIT
address=$(docker port "$container" 3000/tcp)
for _ in {1..60}; do
  status=$(curl -s --max-time 3 -o /dev/null -w '%{http_code}' "http://$address/health/ready") || true
  if [[ $status == 200 ]]; then exit 0; fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$container") != true ]]; then break; fi
  sleep 2
done
docker logs "$container"
echo 'Release image failed readiness on the host-published port.' >&2
exit 1
