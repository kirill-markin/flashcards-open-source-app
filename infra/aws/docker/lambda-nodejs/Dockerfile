FROM public.ecr.aws/sam/build-nodejs24.x@sha256:134b0be8d78f1e91599621baae91d7cfd9fece322009b8051b19c1c1dfec427b

RUN npm install --global --allow-scripts=yarn@1.22.22 yarn@1.22.22

RUN npm install --global --allow-scripts=pnpm@12.31.0 pnpm@12.31.0

RUN npm install --global --allow-scripts=bun@1.5.0 bun@1.5.0

RUN npm install --global typescript@7.1.2

ARG ESBUILD_VERSION=0.28.2
RUN npm install --global --allow-scripts=esbuild@$ESBUILD_VERSION esbuild@$ESBUILD_VERSION

RUN mkdir /tmp/npm-cache && \
    chmod -R 777 /tmp/npm-cache && \
    npm config --global set cache /tmp/npm-cache

RUN mkdir /tmp/yarn-cache && \
    chmod -R 777 /tmp/yarn-cache && \
    yarn config set cache-folder /tmp/yarn-cache

RUN mkdir /tmp/pnpm-cache && \
    chmod -R 777 /tmp/pnpm-cache && \
    pnpm config --global set store-dir /tmp/pnpm-cache

RUN npm config --global set update-notifier false

RUN /sbin/useradd -u 1000 user && chmod 711 /

RUN mkdir /tmp/bun-cache && \
    chmod -R 777 /tmp/bun-cache && \
    echo -e "[install.cache]\ndir = \"/tmp/bun-cache\"\ndisable = true" >> /home/user/.bunfig.toml

USER nobody

CMD [ "esbuild" ]
