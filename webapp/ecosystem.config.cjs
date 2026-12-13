module.exports = {
  apps: [
    {
      name: 'cineplex-autobooker',
      script: './server/dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '500M',
      env: {
        NODE_ENV: 'production',
        PORT: 4100,
      },
    },
  ],
};
