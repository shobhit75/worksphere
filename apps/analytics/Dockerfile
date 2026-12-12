FROM python:3.12-slim
WORKDIR /app
COPY apps/analytics/requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY apps/analytics /app
ENV PYTHONPATH=/app
EXPOSE 8000
CMD ["sh", "-c", "if [ \"$ROLE\" = \"worker\" ]; then python worker.py; else uvicorn app.main:app --host 0.0.0.0 --port 8000; fi"]
