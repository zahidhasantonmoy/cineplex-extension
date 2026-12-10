module.exports = {
  apps: [
    {
      name: 'cineplex-autobooker',
      script: 'server/dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      env: {
        NODE_ENV: 'production',
        PORT: 4100,
        HOST: '0.0.0.0',
        DATA_DIR: './data',
      },
    },
  ],
};
