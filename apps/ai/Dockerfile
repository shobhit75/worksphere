# WorkSphere AI service. Build context is the repository root (like the other services).
FROM python:3.12-slim AS deps
ENV PIP_NO_CACHE_DIR=1 PIP_DISABLE_PIP_VERSION_CHECK=1
COPY apps/ai/requirements.txt /tmp/requirements.txt
RUN python -m venv /opt/venv && /opt/venv/bin/pip install -r /tmp/requirements.txt

FROM python:3.12-slim
ENV PATH=/opt/venv/bin:$PATH PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=/app
# Unprivileged user with a fixed uid so Kubernetes/compose can enforce runAsNonRoot.
RUN groupadd --gid 10001 ai && useradd --uid 10001 --gid ai --no-create-home --shell /usr/sbin/nologin ai
COPY --from=deps /opt/venv /opt/venv
WORKDIR /app
COPY --chown=root:root apps/ai/app ./app
COPY --chown=root:root apps/ai/pipeline ./pipeline
COPY --chown=root:root apps/ai/prompts ./prompts
COPY --chown=root:root apps/ai/data ./data
USER 10001:10001
EXPOSE 8100
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD python -c "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8100/healthz', timeout=2).status==200 else 1)"
CMD ["uvicorn", "app.main:app_factory", "--factory", "--host", "0.0.0.0", "--port", "8100", "--no-server-header"]
