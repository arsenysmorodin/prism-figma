FROM node:24-bookworm-slim AS plugin
WORKDIR /src
COPY build.mjs .
COPY figma figma
COPY src src
RUN node build.mjs

FROM python:3.13-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends libatomic1 libstdc++6 && rm -rf /var/lib/apt/lists/*
COPY --from=plugin /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY company/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY company company
COPY src/*.mjs src/
COPY --from=plugin /src/public/prism-figma.zip public/prism-figma.zip
CMD ["gunicorn","--workers","1","--threads","3","--timeout","150","--bind","0.0.0.0:8000","company.server:app"]
