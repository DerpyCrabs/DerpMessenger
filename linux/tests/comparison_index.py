"""Index archived Wayland comparisons. Run after collecting target/parity."""
from pathlib import Path
from statistics import mean
import json
import subprocess

from PIL import Image, ImageChops, ImageStat

root = Path(__file__).resolve().parents[1] / "target/parity"
pairs = []
for path in sorted(root.glob("compare-*.png")):
    with Image.open(path) as src:
        assert src.width % 2 == 0, path
        w, h = src.width // 2, src.height
        rgb = src.convert("RGB")
    delta = ImageChops.difference(rgb.crop((0, 0, w, h)), rgb.crop((w, 0, w * 2, h)))
    pairs.append((mean(ImageStat.Stat(delta).mean), path.name, w, h))

lines = [
    "# Сравнения DerpMessenger",
    "",
    f"Количество пар в архиве — {len(pairs)}. Слева веб, справа Rune. В таблице указаны размеры одной половины.",
    "Пары отсортированы по средней абсолютной разнице каналов RGB от 0 до 255. "
    "Смена темы, прокрутка, курсор и время съёмки тоже влияют на результат. "
    "Сравнение относится к сохранённым кадрам разных сборок.",
    "",
    "| Сценарий | Размер | Разница RGB |",
    "| --- | --- | ---: |",
]
for score, name, w, h in sorted(pairs, reverse=True):
    lines.append(f"| [{name[8:-4]}]({name}) | {w} × {h} | {score:.2f} |")

movies = sorted(root.glob("*.mp4"))
lines += ["", f"## Видеозаписи ({len(movies)})", "", "| Файл | Размер | Секунды | Кадры |", "| --- | --- | ---: | ---: |"]
for movie in movies:
    result = subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=width,height,duration,nb_frames", "-of", "json", movie
    ], timeout=10)
    video = json.loads(result)["streams"][0]
    lines.append(f"| [{movie.stem}]({movie.name}) | {video['width']} × {video['height']} | "
                 f"{float(video['duration']):.2f} | {video['nb_frames']} |")

# Compare only the recordings explicitly exported side by side. Single-client
# recordings in the same folder can have the same aspect ratio.
def motion(movie):
    frame_size = 512 * 144 * 3
    with subprocess.Popen([
        'ffmpeg', '-v', 'error', '-threads', '2', '-i', movie,
        '-vf', 'scale=512:144:flags=area', '-fps_mode', 'passthrough',
        '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'
    ], stdout=subprocess.PIPE) as stream:
        scores = []
        while data := stream.stdout.read(frame_size):
            frame = Image.frombytes('RGB', (512, 144), data)
            delta = ImageChops.difference(frame.crop((0, 0, 256, 144)), frame.crop((256, 0, 512, 144)))
            scores.append(mean(ImageStat.Stat(delta).mean))
        if stream.wait() or not scores:
            raise RuntimeError(movie)
    return scores


rows = [
    "## Покадровое сравнение переходов",
    "",
    "Каждая половина приведена к 256 × 144. Показана средняя абсолютная разница RGB в одинаковых по номеру кадрах. "
    "Номер пикового кадра отсчитывается от единицы. Расхождение момента клика тоже влияет на результат. "
    "Это архив разных версий, по этим числам нельзя судить о скорости текущего клиента.",
    "",
    "| Запись | Кадров | Начало | Среднее | Пик | Кадр пика | Конец |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
]
for movie in sorted(root.glob('compare-*.mp4')):
    values = motion(movie)
    peak = max(values)
    rows.append(f"| [{movie.stem[8:]}]({movie.name}) | {len(values)} | {values[0]:.2f} | "
                f"{mean(values):.2f} | {peak:.2f} | {values.index(peak) + 1} | {values[-1]:.2f} |")
(root / "COMPARISONS.md").write_text("\n".join(lines + [""] + rows) + "\n")
