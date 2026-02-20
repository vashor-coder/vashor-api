import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import pdfParse from 'pdf-parse';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const app = express();
app.use(cors()); // Разрешаем запросы с любых доменов (включая Chrome Extension)
app.use(express.json());

// Настройка хранилища для загрузки PDF (в оперативной памяти)
const upload = multer({ storage: multer.memoryStorage() });

// Инициализация Supabase с использованием сервисного ключа (права администратора)
const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_KEY
);

// === 1. ЭНДПОИНТ ДЛЯ РАСШИРЕНИЯ (Анализ текста) ===
app.post('/api/analyze', async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Нет токена авторизации' });

        const token = authHeader.replace('Bearer ', '');

        // 1. Проверяем токен юзера через Supabase
        const { data: { user }, error: authError } = await supabase.auth.getUser(token);
        if (authError || !user) return res.status(401).json({ error: 'Неверный токен' });

        // 2. Достаем личную стратегию пользователя из базы
        const { data: strategyData, error: dbError } = await supabase
            .from('strategies')
            .select('strategy_text')
            .eq('user_id', user.id)
            .single();

        if (dbError || !strategyData) {
            return res.status(404).json({ error: 'Стратегия не найдена. Обратитесь к администратору.' });
        }

        const strategyText = strategyData.strategy_text;
        const { headline, body } = req.body;

        // 3. Отправляем запрос к Gemini
        const prompt = `
        Ты - строгий JSON-генератор. Верни только валидный JSON.
        Стратегия: ${strategyText}
        Анализируемый текст: "${headline} ${body}"
        Формат JSON:
        { "score": 0-100, "summary": "строка", "errors": ["строка1", "строка2"] }
        `;

        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        });

        const json = await response.json();
        if (json.error) throw new Error(json.error.message);

        let rawText = json.candidates[0].content.parts[0].text;
        rawText = rawText.replace(/```json/g, "").replace(/```/g, "").trim();
        
        const cleanJson = JSON.parse(rawText);

        // 4. Возвращаем результат в расширение
        res.json(cleanJson);

    } catch (error) {
        console.error('Analyze Error:', error);
        res.status(500).json({ error: error.message });
    }
});

// === 2. ЭНДПОИНТ ДЛЯ АДМИНКИ (Загрузка PDF) ===
// upload.single('pdf') означает, что мы ждем файл в поле 'pdf'
app.post('/api/admin/upload-pdf', upload.single('pdf'), async (req, res) => {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader) return res.status(401).json({ error: 'Нет токена' });

        const token = authHeader.replace('Bearer ', '');
        const targetUserId = req.body.user_id; // ID пользователя, которому назначаем стратегию

        if (!targetUserId || !req.file) {
            return res.status(400).json({ error: 'Не указан user_id или не прикреплен файл' });
        }

        // 1. Проверяем, кто делает запрос
        const { data: { user } } = await supabase.auth.getUser(token);
        
        // 2. Проверяем, является ли он админом
        const { data: profile } = await supabase
            .from('profiles')
            .select('role')
            .eq('id', user.id)
            .single();

        if (!profile || profile.role !== 'admin') {
            return res.status(403).json({ error: 'Доступ запрещен. Вы не администратор.' });
        }

        // 3. Извлекаем текст из PDF
        const pdfData = await pdfParse(req.file.buffer);
        const extractedText = pdfData.text;

        // 4. Сохраняем (или обновляем) стратегию в базе данных
        const { error: upsertError } = await supabase
            .from('strategies')
            .upsert(
                { user_id: targetUserId, strategy_text: extractedText },
                { onConflict: 'user_id' } // Если стратегия уже есть - перезапишет
            );

        if (upsertError) throw upsertError;

        res.json({ success: true, message: 'Стратегия успешно загружена и привязана к пользователю' });

    } catch (error) {
        console.error('PDF Upload Error:', error);
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Vashor Server is running on port ${PORT}`);
});