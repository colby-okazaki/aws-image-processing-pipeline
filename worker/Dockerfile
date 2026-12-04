FROM python:3.12-slim
WORKDIR /app
# Decode limit (64 MP); see app/processing.py. Set here so it applies however cv2 is imported.
ENV OPENCV_IO_MAX_IMAGE_PIXELS=67108864
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app ./app
CMD ["python", "-m", "app.main"]
