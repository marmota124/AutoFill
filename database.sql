CREATE DATABASE IF NOT EXISTS lector_documentos
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE lector_documentos;

CREATE TABLE IF NOT EXISTS curps (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre_archivo VARCHAR(255) NOT NULL,
  tipo_archivo VARCHAR(20) NOT NULL,
  nombre_completo VARCHAR(180) NULL,
  curp VARCHAR(18) NOT NULL,
  edad INT NULL,
  creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS actas_nacimiento (
  id INT AUTO_INCREMENT PRIMARY KEY,
  nombre_archivo VARCHAR(255) NOT NULL,
  tipo_archivo VARCHAR(20) NOT NULL,
  nombre_completo VARCHAR(180) NULL,
  fecha_nacimiento VARCHAR(20) NULL,
  edad INT NULL,
  sexo VARCHAR(20) NULL,
  lugar_nacimiento VARCHAR(120) NULL,
  curp VARCHAR(18) NULL,
  creado_en TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);