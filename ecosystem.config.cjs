/** PM2 process file — keep at repo root next to `dist/` after `npm run build`. */
module.exports = {
  apps: [
    {
      name: 'overpump',
      cwd: __dirname,
      script: 'dist/main.js',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 20,
      min_uptime: '10s',
      env: {
        NODE_ENV: 'production',
      },
    },
  ],
};
