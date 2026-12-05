# JDK 21: permite executar directamente um ficheiro .java (single-file source launch)
FROM eclipse-temurin:21-jdk-alpine
WORKDIR /app
COPY BancoLegado.java .
RUN javac BancoLegado.java          # compila na construção da imagem
EXPOSE 8443
CMD ["java", "-Dstdout.encoding=UTF-8", "BancoLegado"]
