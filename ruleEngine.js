// ruleEngine.js

import fs from 'fs/promises';
import path from 'path';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { connect } from '@lancedb/lancedb';
import { LanceDB } from '@langchain/community/vectorstores/lancedb';
import { OpenAIEmbeddings, ChatOpenAI } from '@langchain/openai';
import { PromptTemplate } from '@langchain/core/prompts';
import { StringOutputParser } from '@langchain/core/output_parsers';
import { RunnableSequence, RunnablePassthrough } from "@langchain/core/runnables";
import { RecursiveCharacterTextSplitter } from "langchain/text_splitter";

/**
 * Extracts text from a specified range of pages in a PDF document.
 */
async function getTextFromPages(pdf, startPage, endPage) {
    let text = '';
    for (let i = startPage; i <= endPage; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        const pageText = content.items.map(item => item.str).join(' ');
        text += pageText + '\n\n';
    }
    return text.trim();
}

/**
 * Ingests a PDF. If a metadata outline (ToC) exists, it chunks the document by
 * section. If not, it falls back to chunking page by page.
 */
export async function ingestAndIndexPdf(pdfPath, dbPath, tableName, apiKey) {
    console.log('Starting PDF ingestion...');
    const data = new Uint8Array(await fs.readFile(pdfPath));

    const loadingTask = pdfjsLib.getDocument({
        data,
        cMapUrl: './node_modules/pdfjs-dist/cmaps/',
        cMapPacked: true,
    });

    const pdf = await loadingTask.promise;
    console.log(`PDF loaded with ${pdf.numPages} pages.`);

    const chunks = [];
    const outline = await pdf.getOutline();


    // --- NEW: Initialize the text splitter ---
    const textSplitter = new RecursiveCharacterTextSplitter({
        chunkSize: 2000, // Max characters per chunk
        chunkOverlap: 200,  // Characters to overlap between chunks
    });

    if (outline && outline.length > 0) {
        // --- PRIMARY STRATEGY: Use the metadata outline (Table of Contents) ---
        console.log('✅ Metadata outline found. Processing sections...');
        const sections = [];

        for (const item of outline) {
            // This logic handles various ways destinations can be stored
            let dest;
            if (typeof item.dest === 'string') {
                dest = await pdf.getDestination(item.dest);
            } else if (Array.isArray(item.dest)) {
                dest = item.dest;
            }

            if (dest) {
                const ref = dest[0];
                const pageIndex = await pdf.getPageIndex(ref);
                sections.push({ title: item.title, page: pageIndex + 1 });
            }
        }
        sections.sort((a, b) => a.page - b.page);

        for (let i = 0; i < sections.length; i++) {
            const currentSection = sections[i];
            const nextSection = sections[i + 1];
            const startPage = currentSection.page;
            const endPage = nextSection ? nextSection.page - 1 : pdf.numPages;

            if (startPage > endPage) continue;

            console.log(`   Extracting section: "${currentSection.title}" (Pages ${startPage}-${endPage})`);
            const content = await getTextFromPages(pdf, startPage, endPage);
              if (content.trim().length > 50) {
                // --- FIX: Use the text splitter on the large content ---
                const splitDocs = await textSplitter.createDocuments(
                    [content], // The text from the section
                    [{   // The metadata to attach to each new, smaller chunk
                        source: path.basename(pdfPath),
                        section: currentSection.title,
                        pageRange: `${startPage}-${endPage}`,
                    }]
                );
                chunks.push(...splitDocs); // Add the newly created smaller chunks to the list
            }
        }
    } else {
        // --- FALLBACK STRATEGY: Chunk page by page ---
        console.warn('⚠️ No metadata outline found in PDF. Falling back to page-by-page chunking.');
        console.warn('   This is less precise but will still work. For best results, use a PDF with a navigable Table of Contents.');

        for (let i = 1; i <= pdf.numPages; i++) {
            console.log(`   Extracting page ${i}...`);
            const page = await pdf.getPage(i);
            const content = await page.getTextContent();
            const pageText = content.items.map(item => item.str).join(' ');
            
            if (pageText.trim().length > 50) { // Avoid creating chunks for empty or near-empty pages
                chunks.push({
                    pageContent: pageText,
                    metadata: {
                        source: path.basename(pdfPath),
                        section: `Page ${i}`,
                        pageRange: `${i}`,
                    },
                });
            }
        }
    }

    if (chunks.length === 0) {
        throw new Error("Failed to create any text chunks from the PDF. The document may be empty or unreadable.");
    }

    console.log(`\nSuccessfully created ${chunks.length} chunks. Now creating vector store...`);

    const db = await connect(dbPath);
    // Overwrite the table to ensure a fresh start
    // const table = await db.createTable(tableName, [{ vector: [], text: "", source: "", section: "" }], { writeMode: 'overwrite' });
    
 // const vectorStore = await LanceDB.fromDocuments(chunks, new OpenAIEmbeddings({ openAIApiKey: apiKey }), { table });
    const vectorStore = await LanceDB.fromDocuments(chunks, new OpenAIEmbeddings({ openAIApiKey: apiKey }), { db, tableName });
    
    console.log('Vector store created successfully.');
    return vectorStore;
}

/**
 * Creates a rule-checking agent that can analyze a player's action against the rulebook.
 */
export async function createRuleChecker(vectorStore, apiKey) {
    const retriever = vectorStore.asRetriever(4); // Retrieve top 4 most relevant chunks
    const llm = new ChatOpenAI({ openAIApiKey: apiKey, modelName: "gpt-4-turbo", temperature: 0 });

    const queryGenerationPrompt = PromptTemplate.fromTemplate(
        "Based on the following game action, what is the most specific rule or game mechanic I should search for in the rulebook? Game Action: {action}\n\nSearch Query:"
    );

    const analysisPrompt = PromptTemplate.fromTemplate(
        `You are an expert TTRPG Game Master. Your task is to determine if a player's action violates a specific rule, based ONLY on the provided context.

        Player's Action:
        {action}

        Retrieved Rules from Rulebook:
        <context>
        {context}
        </context>

        Analysis:
        - First, state whether the action is VALID or a VIOLATION based on the retrieved rules.
        - Then, provide a concise explanation for your decision, quoting the specific rule that applies.
        - If the provided rules are insufficient to make a clear decision, state that and explain what information is missing.`
    );

    const chain = RunnableSequence.from([
        {
            action: (input) => input.action,
            retrieved_documents: RunnableSequence.from([
                queryGenerationPrompt,
                llm,
                new StringOutputParser(),
                retriever
            ])
        },
        {
            action: (previousStep) => previousStep.action,
            context: (previousStep) => previousStep.retrieved_documents.map(doc => `Section: ${doc.metadata.section}\n${doc.pageContent}`).join("\n\n---\n\n")
        },
        new RunnablePassthrough({
            func: (input) => {
                if (input.action.includes("(rulebook)")) {
                    console.log("\n--- 📖 RETRIEVED RULEBOOK CONTEXT (Rulebook Command Activated) 📖 ---\n");
                    console.log(input.context);
                    console.log("\n---------------------------------------------------------------------\n");
                }
                return input;
            }
        }),
        analysisPrompt,
        llm,
        new StringOutputParser(),
    ]);

    return chain;
}
