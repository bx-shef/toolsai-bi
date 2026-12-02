# toolsai-bi

Единый REST-сервис BX-SHEF для облачного и коробочного Битрикс24.

Первый этап — локальная проверка подписанных инструментов отчётов на тестовых данных. Нужен Node.js 24.

```sh
npm run check
BI_FIXTURE=1 npm start
```

- [Локальный запуск и тесты](docs/LOCAL_TEST.md)
- [Архитектура](docs/ARCHITECTURE.md)
- [Развёртывание](docs/DEPLOYMENT.md)
- [Открытые вопросы и состояние](docs/OPEN_QUESTIONS.md)
