import express from 'express';
import { KokoroTTS } from 'kokoro-js';

const app = express();
app.use(express.json());

console.log("Завантаження нейромережі Kokoro-82M...");
// Автоматично завантажує оптимізовану модель від Onnx-Community
const tts = await KokoroTTS.from_pretrained("onnx-community/Kokoro-82M-ONNX", { dtype: "q8" });
console.log("Модель успішно завантажена в пам'ять Mac!");

app.post('/v1/audio/speech', async (req, res) => {
    try {
        const { input, voice } = req.body;
        console.log(`Генерація мовлення для фрази: "${input}"`);
        
        const audio = await tts.generate(input, { voice: voice || "af_bella" });
        
        // Отримуємо бінарний буфер аудіофайлу
        const audioBuffer = Buffer.from(await audio.to_buffer());
        
        res.set({
            'Content-Type': 'audio/wav',
            'Content-Length': audioBuffer.length
        });
        res.send(audioBuffer);
    } catch (error) {
        console.error("Помилка генерації звуку:", error);
        res.status(500).json({ error: error.message });
    }
});

app.listen(8000, '127.0.0.1', () => {
    console.log("Сервер нейро-озвучки Kokoro працює на http://127.0.0.1:8000");
});
